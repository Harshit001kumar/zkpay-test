import crypto from "crypto";
import { Buffer } from "buffer";
import {
  createPublicClient,
  createWalletClient,
  http,
  fallback,
  parseAbi,
  getAddress,
  isAddress,
  formatUnits,
  parseUnits,
  encodeFunctionData,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base, arbitrum, polygon, bsc } from "viem/chains";
import { CONTRACTS, normalizeChain, SWAP_ALLOWED_TOKENS, getTreasuryAddressForChain } from "@/lib/constants";
import { toPublicAssetId } from "./upstreamAssets";
import {
  type ProxySwapOrder,
  getProxyOrderByAddress,
  getProxyOrderBySwapId,
  getPendingProxyOrders,
  getForwardedOrUncreditedProxyOrders,
  getPendingInternalSweeps,
  getRecentProxyOrders,
  updateProxySwapOrder,
  claimOrderForForwarding,
  claimOrderForRefund,
  claimOrderForRecovery,
  getDecryptedProxyPrivateKey,
} from "./proxySwapStore";
import { creditPartnerFeeOnSettlement } from "./partnerBalanceStore";
import {
  notifyProxySwapSettledToDiscord,
  maybeSendDailyDiscordReview,
} from "./discordNotifier";
import { getRelayerWalletClient, getRelayerWalletClientForChain } from "./relayer";
import { decodeBase58 } from "./proxyWallets";
import {
  getResilientPublicClientForChain,
  fetchResilientSolanaRpc,
  getEvmRpcConfig,
  buildOneClickHeaders,
} from "./rpcConfig";
import {
  POOL_SUPPORTED_ASSETS,
  recordLiquidityTransfer,
  type PoolAssetDefinition,
} from "./liquidityConfig";
import { getLiveTokenPriceUsd, computeTwoCentsAtomic } from "./priceService";

const ERC20_ABI = parseAbi([
  "function balanceOf(address account) view returns (uint256)",
  "function transfer(address to, uint256 amount) returns (bool)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
]);

// EIP-3009 transferWithAuthorization ABI (supported by USDC on Base, Polygon, Arbitrum)
const EIP3009_ABI = parseAbi([
  "function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)",
]);

// Deterministic CREATE2 address for Multicall3 across all EVM chains (Base, Polygon, Arb, BSC, Mainnet)
const MULTICALL3_ADDRESS = "0xcA11bde05977b3631167028862bE2a173976CA11" as const;

const MULTICALL3_ABI = parseAbi([
  "function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])",
  "function aggregate3Value((address target, bool allowFailure, uint256 value, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])",
]);

// Known USDC addresses that support EIP-3009 (Circle's native USDC)
const EIP3009_USDC: Record<string, `0x${string}`> = {
  base: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  arb: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
  polygon: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359",
};

// EIP-712 domain for USDC transferWithAuthorization
const USDC_EIP712_NAMES: Record<string, string> = {
  base: "USD Coin",
  arb: "USD Coin",
  polygon: "USD Coin",
};
const USDC_EIP712_VERSIONS: Record<string, string> = {
  base: "2",
  arb: "2",
  polygon: "2",
};
const CHAIN_IDS: Record<string, number> = {
  eth: 1,
  base: 8453,
  arb: 42161,
  polygon: 137,
  bsc: 56,
};

// ─── BSC Dynamic Gas Calculation ───
// BSC gas advances are 100% dynamic (no fixed BNB floor): advance = live gasPrice × gas units × safety margin.
// At ~0.1–1 gwei this is ~$0.01–$0.25 instead of a flat ~$0.50, and unused BNB is swept back to the relayer.
// The only floor is on the gas PRICE (BSC validators reject txs below 0.1 gwei).
const BSC_MIN_GAS_PRICE = 100_000_000n; // 0.1 gwei
const BSC_FALLBACK_GAS_PRICE = 1_000_000_000n; // 1 gwei, used only if the RPC gasPrice call fails

// Hard per-chain gas-price and single-advance ceilings to protect the Relayer tank from spoofed/glitchy RPCs.
export const MAX_RELAYER_GAS_PRICE_WEI: Record<string, bigint> = {
  base: 20_000_000_000n,
  arb: 20_000_000_000n,
  polygon: 800_000_000_000n,
  bsc: 20_000_000_000n,
  eth: 120_000_000_000n,
};

export const MAX_RELAYER_ADVANCE_WEI: Record<string, bigint> = {
  base: 2_000_000_000_000_000n, // 0.002 ETH
  arb: 2_000_000_000_000_000n, // 0.002 ETH
  polygon: 500_000_000_000_000_000n, // 0.5 POL
  bsc: 5_000_000_000_000_000n, // 0.005 BNB
  eth: 5_000_000_000_000_000n,
};

export function assertSafeRelayerGasAdvance(
  chainKey: string,
  gasPriceWei: bigint,
  advanceAmountWei: bigint
): void {
  const maxGas = MAX_RELAYER_GAS_PRICE_WEI[chainKey] ?? 50_000_000_000n;
  const maxAdv = MAX_RELAYER_ADVANCE_WEI[chainKey] ?? 2_000_000_000_000_000n;
  if (gasPriceWei > maxGas) {
    throw new Error(
      `Relayer safety halt on ${chainKey}: gasPrice ${gasPriceWei} exceeds ceiling ${maxGas}.`
    );
  }
  if (advanceAmountWei <= 0n || advanceAmountWei > maxAdv) {
    throw new Error(
      `Relayer safety halt on ${chainKey}: advance ${advanceAmountWei} exceeds ceiling ${maxAdv}.`
    );
  }
}

/**
 * Preemptively notifies NEAR Intents 1Click service (POST /v0/deposit/submit)
 * that a deposit transaction has been broadcast for the specified solver deposit address.
 * This registers the tx in NEAR Intents' mempool indexer, preventing solver timeouts
 * while awaiting slow block explorers.
 */
export async function notifyNearIntentsDepositSubmit(
  depositAddress: string,
  txHash: string
): Promise<boolean> {
  if (!depositAddress || !txHash) return false;
  try {
    const res = await fetch("https://1click.chaindefuser.com/v0/deposit/submit", {
      method: "POST",
      headers: buildOneClickHeaders(true),
      body: JSON.stringify({
        txHash,
        depositAddress,
      }),
      signal: AbortSignal.timeout(6000),
    });
    if (res.ok) {
      console.log(
        `[ProxyForwarder] ✓ Preemptively submitted deposit tx ${txHash} for ${depositAddress} to Near Intents 1Click.`
      );
      return true;
    } else {
      const errText = await res.text().catch(() => "");
      console.warn(
        `[ProxyForwarder] Near Intents deposit/submit returned ${res.status}: ${errText}`
      );
      return false;
    }
  } catch (err: any) {
    console.warn(
      `[ProxyForwarder] Failed to notify Near Intents deposit/submit:`,
      err?.message || err
    );
    return false;
  }
}

/**
 * Returns legacy gasPrice overrides for chains (Polygon, BSC) whose validators reject
 * default EIP-1559 tips below network minimums (e.g. Polygon 25-30 gwei tip floor).
 */
async function getChainRelayerTxOverrides(
  chainKey: string,
  publicClient: any
): Promise<{ type: "legacy"; gasPrice: bigint } | Record<string, never>> {
  if (chainKey !== "polygon" && chainKey !== "bsc") return {};
  const minFloor = chainKey === "polygon" ? 35_000_000_000n : BSC_MIN_GAS_PRICE;
  const fallbackGas = chainKey === "polygon" ? 45_000_000_000n : BSC_FALLBACK_GAS_PRICE;
  const liveGas = (await publicClient.getGasPrice().catch(() => fallbackGas)) as bigint;
  const boosted = (liveGas * 125n) / 100n;
  return {
    type: "legacy" as const,
    gasPrice: boosted > minFloor ? boosted : minFloor,
  };
}

/**
 * Signs an EIP-3009 transferWithAuthorization and has the relayer submit it.
 * The proxy wallet signs off-chain (no gas needed), the relayer pays all gas.
 */
async function executeGaslessUsdcTransfer(params: {
  proxyAccount: ReturnType<typeof privateKeyToAccount>;
  tokenAddress: `0x${string}`;
  to: `0x${string}`;
  value: bigint;
  chainKey: string;
  publicClient: any;
}): Promise<string> {
  const { proxyAccount, tokenAddress, to, value, chainKey, publicClient } = params;
  const chainId = CHAIN_IDS[chainKey];
  const nonce = ("0x" + crypto.randomBytes(32).toString("hex")) as `0x${string}`;
  const validAfter = 0n;
  const validBefore = BigInt(Math.floor(Date.now() / 1000) + 3600); // 1 hour

  // EIP-712 typed data for transferWithAuthorization
  const domain = {
    name: USDC_EIP712_NAMES[chainKey] || "USD Coin",
    version: USDC_EIP712_VERSIONS[chainKey] || "2",
    chainId,
    verifyingContract: tokenAddress,
  };

  const types = {
    TransferWithAuthorization: [
      { name: "from", type: "address" },
      { name: "to", type: "address" },
      { name: "value", type: "uint256" },
      { name: "validAfter", type: "uint256" },
      { name: "validBefore", type: "uint256" },
      { name: "nonce", type: "bytes32" },
    ],
  };

  const message = {
    from: proxyAccount.address,
    to,
    value,
    validAfter,
    validBefore,
    nonce,
  };

  // Proxy signs the authorization off-chain (no gas!)
  const signature = await proxyAccount.signTypedData({
    domain,
    types,
    primaryType: "TransferWithAuthorization",
    message,
  });

  // Split signature into v, r, s
  const r = ("0x" + signature.slice(2, 66)) as `0x${string}`;
  const s = ("0x" + signature.slice(66, 130)) as `0x${string}`;
  const v = parseInt(signature.slice(130, 132), 16);

  // Relayer on THIS chain submits the authorization (relayer pays gas)
  const relayer = getRelayerWalletClientForChain(chainKey);
  const relayerTxOverrides = await getChainRelayerTxOverrides(chainKey, publicClient);
  const txHash = await relayer.writeContract({
    account: relayer.account,
    address: tokenAddress,
    abi: EIP3009_ABI,
    functionName: "transferWithAuthorization",
    args: [proxyAccount.address, to, value, validAfter, validBefore, nonce, v, r, s],
    ...relayerTxOverrides,
  });

  return txHash;
}

interface GaslessTransferOutput {
  to: `0x${string}`;
  value: bigint;
}

/**
 * Bundles multiple EIP-3009 USDC transfers into a single atomic transaction
 * via Multicall3 (or falls back to single/sequential execution).
 */
async function executeBundledGaslessUsdcTransfers(params: {
  proxyAccount: ReturnType<typeof privateKeyToAccount>;
  tokenAddress: `0x${string}`;
  outputs: GaslessTransferOutput[];
  chainKey: string;
  publicClient: any;
}): Promise<{ txHash: string; feeConfirmed: boolean }> {
  const { proxyAccount, tokenAddress, outputs, chainKey, publicClient } = params;
  const validOutputs = outputs.filter((o) => o.value > 0n);

  if (validOutputs.length === 0) {
    throw new Error("No non-zero outputs for gasless USDC transfer.");
  }

  // If only 1 output, call transferWithAuthorization directly
  if (validOutputs.length === 1) {
    const txHash = await executeGaslessUsdcTransfer({
      proxyAccount,
      tokenAddress,
      to: validOutputs[0].to,
      value: validOutputs[0].value,
      chainKey,
      publicClient,
    });
    return { txHash, feeConfirmed: false };
  }

  // Multiple outputs: build EIP-3009 signatures for each recipient
  const chainId = CHAIN_IDS[chainKey];
  const validAfter = 0n;
  const validBefore = BigInt(Math.floor(Date.now() / 1000) + 3600); // 1 hour

  const domain = {
    name: USDC_EIP712_NAMES[chainKey] || "USD Coin",
    version: USDC_EIP712_VERSIONS[chainKey] || "2",
    chainId,
    verifyingContract: tokenAddress,
  };

  const types = {
    TransferWithAuthorization: [
      { name: "from", type: "address" },
      { name: "to", type: "address" },
      { name: "value", type: "uint256" },
      { name: "validAfter", type: "uint256" },
      { name: "validBefore", type: "uint256" },
      { name: "nonce", type: "bytes32" },
    ],
  };

  const calls: { target: `0x${string}`; allowFailure: boolean; callData: `0x${string}` }[] = [];

  for (const out of validOutputs) {
    const nonce = ("0x" + crypto.randomBytes(32).toString("hex")) as `0x${string}`;
    const message = {
      from: proxyAccount.address,
      to: out.to,
      value: out.value,
      validAfter,
      validBefore,
      nonce,
    };

    const signature = await proxyAccount.signTypedData({
      domain,
      types,
      primaryType: "TransferWithAuthorization",
      message,
    });

    const r = ("0x" + signature.slice(2, 66)) as `0x${string}`;
    const s = ("0x" + signature.slice(66, 130)) as `0x${string}`;
    const v = parseInt(signature.slice(130, 132), 16);

    const callData = encodeFunctionData({
      abi: EIP3009_ABI,
      functionName: "transferWithAuthorization",
      args: [proxyAccount.address, out.to, out.value, validAfter, validBefore, nonce, v, r, s],
    });

    calls.push({
      target: tokenAddress,
      allowFailure: false,
      callData,
    });
  }

  // Submit via Multicall3 using the Relayer
  const relayer = getRelayerWalletClientForChain(chainKey);
  try {
    const relayerTxOverrides = await getChainRelayerTxOverrides(chainKey, publicClient);
    const txHash = await relayer.writeContract({
      account: relayer.account,
      address: MULTICALL3_ADDRESS,
      abi: MULTICALL3_ABI,
      functionName: "aggregate3",
      args: [calls],
      ...relayerTxOverrides,
    });
    console.log(`[ProxyForwarder] ✓ Atomic Multicall3 bundled ${calls.length} USDC transfers in 1 tx: ${txHash}`);
    return { txHash, feeConfirmed: validOutputs.length > 1 };
  } catch (err: any) {
    console.warn("[ProxyForwarder] Multicall3 bundle failed, falling back to sequential transfers:", err?.message || err);
    let solverHash = "";
    let allConfirmed = true;
    for (let i = 0; i < validOutputs.length; i++) {
      const out = validOutputs[i];
      try {
        const txHash = await executeGaslessUsdcTransfer({
          proxyAccount,
          tokenAddress,
          to: out.to,
          value: out.value,
          chainKey,
          publicClient,
        });
        const rcpt = await publicClient
          .waitForTransactionReceipt({ hash: txHash as `0x${string}`, timeout: 45_000 })
          .catch(() => null);
        if (!rcpt || rcpt.status !== "success") {
          if (i === 0) {
            throw new Error(
              rcpt
                ? `Sequential gasless solver transfer ${txHash} reverted on-chain.`
                : `Sequential gasless solver transfer ${txHash} confirmation timed out.`
            );
          }
          allConfirmed = false;
          console.warn(`[ProxyForwarder] Sequential gasless fee transfer ${txHash} unconfirmed or reverted.`);
        }
        if (i === 0) {
          solverHash = txHash;
        }
      } catch (seqErr: any) {
        if (i === 0) throw seqErr;
        allConfirmed = false;
        console.warn(`[ProxyForwarder] Sequential gasless fee transfer broadcast failed:`, seqErr?.message || seqErr);
      }
    }
    return { txHash: solverHash, feeConfirmed: validOutputs.length > 1 && allConfirmed };
  }
}

// Known token addresses across Tier 2 chains
export const CHAIN_TOKENS: Record<string, Record<string, `0x${string}`>> = {
  base: {
    USDC: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    USDT: "0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2",
    DAI: "0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb",
  },
  arb: {
    USDC: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
    USDCe: "0xFF970A61A04b1cA14834A43f5dE4533eBDDB5CC8",
    USDT: "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9",
    DAI: "0xDA10009cBd5D07dd0CeCc6616156627515b3c58A",
  },
  polygon: {
    USDC: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359",
    USDCe: "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174",
    USDT: "0xc2132D05D31c914a87C6611C10748AEb04B58e8F",
    DAI: "0x8f3Cf7ad23Cd3CaDbD9735AFf958023239c6A063",
    V2_1: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359",
    v2_1: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359",
  },
  bsc: {
    USDT: "0x55d398326f99059fF775485246999027B3197955",
    USDC: "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d",
    BUSD: "0xe9e7CEA3DedcA5984780Bafc599bD69ADd087D56",
  },
};

function getChainConfig(chainStr: string) {
  const { chain, key } = getEvmRpcConfig(chainStr);
  return { chain, key };
}

function getPublicClientForChain(chainStr: string) {
  return getResilientPublicClientForChain(chainStr);
}

function getWalletClientForChain(chainStr: string, account: any) {
  const { chain, transports } = getEvmRpcConfig(chainStr);
  return createWalletClient({
    account,
    chain,
    transport: fallback(transports, { rank: false, retryCount: 2 }),
  });
}

/**
 * Resilient ERC-20 transfer helper that:
 * 1. Uses a 90,000 gas limit so upgradeable proxy tokens (e.g. Polygon USDT0) with cold SSTORE to fresh solver addresses never revert with Out of Gas.
 * 2. Signs a Type-0 legacy transaction with Polygon minimum gas floor (35 gwei), avoiding all EIP-1559 maxFeePerGas < maxPriorityFeePerGas errors.
 * 3. Pre-flight checks native balance before EVERY transfer (including Tx #2 fee transfers): clamps gasPrice if affordable, or automatically advances a top-up from the relayer if gas spiked mid-sweep.
 * 4. Broadcasts via walletClient first, then falls back to direct raw broadcast across all configured RPC endpoints (with headers).
 */
/**
 * Sweeps leftover native gas dust (POL / ETH / BNB) from a single-use proxy wallet back to the Relayer
 * using an exact 21,000-gas legacy transfer leaving 0 stranded dust.
 */
export async function sweepProxyNativeDustToRelayer(
  chainKey: string,
  publicClient: any,
  walletClient: any,
  proxyAccount: ReturnType<typeof privateKeyToAccount>
): Promise<void> {
  try {
    const leftoverNative = (await publicClient.getBalance({
      address: proxyAccount.address,
    })) as bigint;
    const dustGasPrice = (await publicClient.getGasPrice()) as bigint;
    const sweepGas = 21000n;
    const minGasFloor =
      chainKey === "polygon" ? 30_000_000_000n : chainKey === "bsc" ? BSC_MIN_GAS_PRICE : 0n;
    const calculatedGasPrice = (dustGasPrice * 115n) / 100n;
    const effectiveGasPrice = calculatedGasPrice > minGasFloor ? calculatedGasPrice : minGasFloor;
    const txGasCost = sweepGas * effectiveGasPrice;

    if (leftoverNative > (txGasCost * 12n) / 10n) {
      const relayerAddr = getRelayerWalletClientForChain(chainKey).account.address;
      const valueToSend = leftoverNative - txGasCost;
      const dustTx = await walletClient.sendTransaction({
        account: proxyAccount,
        to: relayerAddr,
        value: valueToSend,
        gas: sweepGas,
        gasPrice: effectiveGasPrice,
        type: "legacy",
      });
      await publicClient
        .waitForTransactionReceipt({ hash: dustTx as `0x${string}`, timeout: 25_000 })
        .catch(() => {});
      const nativeSym = chainKey === "polygon" ? "POL" : chainKey === "bsc" ? "BNB" : "ETH";
      console.log(
        `[ProxyForwarder] ✓ Swept ${formatUnits(valueToSend, 18)} ${nativeSym} dust back to relayer: ${dustTx}`
      );
    }
  } catch (dustErr) {
    console.warn("[ProxyForwarder] Native dust sweep warning (non-fatal):", dustErr);
  }
}

export async function sendResilientErc20Transfer(params: {
  chainKey: string;
  publicClient: any;
  walletClient: any;
  proxyAccount: ReturnType<typeof privateKeyToAccount>;
  tokenAddress: `0x${string}`;
  to: `0x${string}`;
  amount: bigint;
}): Promise<{ txHash?: `0x${string}`; error?: string }> {
  const { chainKey, publicClient, walletClient, proxyAccount, tokenAddress, to, amount } = params;
  const gasLimit = 90_000n;
  const minGasFloor = chainKey === "polygon" ? 35_000_000_000n : chainKey === "bsc" ? BSC_MIN_GAS_PRICE : 0n;
  const baseGasPrice = (await publicClient
    .getGasPrice()
    .catch(() => (chainKey === "polygon" ? 40_000_000_000n : 1_000_000_000n))) as bigint;

  let effectiveGasPrice = (baseGasPrice * 125n) / 100n;
  if (effectiveGasPrice < minGasFloor) {
    effectiveGasPrice = minGasFloor;
  }

  const minViableGasPrice = baseGasPrice > minGasFloor ? baseGasPrice : minGasFloor;

  // Pre-flight native gas check before this transfer (protects both Tx #1 and Tx #2!)
  let nativeBal = (await publicClient.getBalance({ address: proxyAccount.address }).catch(() => 0n)) as bigint;
  if (nativeBal < gasLimit * minViableGasPrice) {
    // Proxy wallet does not have enough native gas to cover 90,000 gas at current network gasPrice -> top up from relayer!
    try {
      const relayer = getRelayerWalletClientForChain(chainKey);
      const minTopUpFloor =
        chainKey === "polygon"
          ? parseUnits("0.006", 18)
          : chainKey === "bsc"
          ? 0n // Dynamic: top up exactly neededForTx (gasLimit × live gasPrice × 1.4)
          : 15_000_000_000_000n;
      const neededForTx = (gasLimit * effectiveGasPrice * 14n) / 10n;
      const targetBal = neededForTx > minTopUpFloor ? neededForTx : minTopUpFloor;
      if (targetBal > nativeBal) {
        const topUpAmount = targetBal - nativeBal;
        assertSafeRelayerGasAdvance(chainKey, effectiveGasPrice, topUpAmount);
        const relayerTxOverrides = await getChainRelayerTxOverrides(chainKey, publicClient);
        const fundTx = await relayer.sendTransaction({
          account: relayer.account,
          to: proxyAccount.address,
          value: topUpAmount,
          ...relayerTxOverrides,
        });
        await publicClient.waitForTransactionReceipt({ hash: fundTx, timeout: 35_000 }).catch(() => {});
        await new Promise((r) => setTimeout(r, 2000));
        nativeBal = (await publicClient.getBalance({ address: proxyAccount.address }).catch(() => nativeBal + topUpAmount)) as bigint;
        console.log(`[ProxyForwarder] ✓ Pre-flight gas top-up (${formatUnits(topUpAmount, 18)}) to ${proxyAccount.address}: ${fundTx}`);
      }
    } catch (topUpErr: any) {
      console.warn(`[ProxyForwarder] Pre-flight gas top-up warning on ${chainKey}:`, topUpErr?.message || topUpErr);
    }
  }

  if (nativeBal > 0n && nativeBal < gasLimit * effectiveGasPrice) {
    const maxAffordableGasPrice = (nativeBal * 96n) / (100n * gasLimit);
    if (maxAffordableGasPrice >= minGasFloor && maxAffordableGasPrice >= (baseGasPrice * 90n) / 100n) {
      effectiveGasPrice = maxAffordableGasPrice;
    }
  }

  let primaryErr: any;
  try {
    const hash = await walletClient.writeContract({
      account: proxyAccount,
      address: tokenAddress,
      abi: ERC20_ABI,
      functionName: "transfer",
      args: [to, amount],
      gas: gasLimit,
      gasPrice: effectiveGasPrice,
      type: "legacy",
    });
    if (hash) {
      return { txHash: hash as `0x${string}` };
    }
  } catch (err: any) {
    primaryErr = err;
    console.warn(`[ProxyForwarder] writeContract failed on ${chainKey}, falling back to multi-RPC raw broadcast:`, err?.shortMessage || err?.message || err);
  }

  // Fallback: sign legacy raw transaction locally and broadcast across all endpoints
  const rpcErrors: string[] = [];
  try {
    const { endpoints } = getEvmRpcConfig(chainKey);
    const calldata = encodeFunctionData({
      abi: ERC20_ABI,
      functionName: "transfer",
      args: [to, amount],
    });

    const nonce = await publicClient.getTransactionCount({
      address: proxyAccount.address,
      blockTag: "pending",
    }).catch(() =>
      publicClient.getTransactionCount({
        address: proxyAccount.address,
      })
    );

    const rawTx = await proxyAccount.signTransaction({
      to: tokenAddress,
      data: calldata,
      gas: gasLimit,
      nonce,
      chainId: CHAIN_IDS[chainKey] || 137,
      type: "legacy",
      gasPrice: effectiveGasPrice,
    });

    for (const ep of endpoints) {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 6000);
        const resp = await fetch(ep.url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(ep.headers || {}),
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: Date.now(),
            method: "eth_sendRawTransaction",
            params: [rawTx],
          }),
          signal: controller.signal,
        });
        clearTimeout(timeout);

        if (!resp.ok) {
          rpcErrors.push(`${ep.url}: HTTP ${resp.status}`);
          continue;
        }

        const data = await resp.json();
        if (data?.result && typeof data.result === "string" && data.result.startsWith("0x")) {
          console.log(`[ProxyForwarder] ✓ Direct multi-RPC broadcast succeeded via ${ep.url}: ${data.result}`);
          return { txHash: data.result as `0x${string}` };
        } else if (data?.error) {
          const msg = data.error?.message || JSON.stringify(data.error);
          rpcErrors.push(msg);
          console.warn(`[ProxyForwarder] Direct broadcast to ${ep.url} rejected: ${msg}`);
        }
      } catch (netErr: any) {
        rpcErrors.push(netErr?.message || "Network timeout");
      }
    }
  } catch (rawErr: any) {
    rpcErrors.push(rawErr?.message || String(rawErr));
  }

  const fallbackErrorMsg =
    rpcErrors.find((e) => !e.includes("HTTP ")) ||
    rpcErrors[0] ||
    primaryErr?.cause?.reason ||
    primaryErr?.cause?.shortMessage ||
    primaryErr?.details ||
    primaryErr?.shortMessage ||
    primaryErr?.message ||
    "RPC broadcast failed";

  return { error: String(fallbackErrorMsg).replace(/\.+$/, "") };
}


// In-memory concurrency locks to prevent double-sweeping
const sweepLocks = new Set<string>();

/**
 * FEE SAFETY INVARIANT (single source of truth for every ERC-20 solver forward):
 *
 * The solver may only ever receive (liveBalance − fees), and ONLY while the user's principal is
 * still sitting in the proxy. Any balance at or below the fee total belongs to ZkPay / the partner
 * and must NEVER be forwarded to the solver: the quote is FLEX_INPUT, so the solver silently
 * absorbs any extra tokens and the fee is lost.
 *
 * `expectedNetUnits` is the net we computed when the deposit was detected. If the live net is far
 * below it, the principal has already left (stale RPC read, concurrent sweep, or a previous
 * forward that confirmed late) and we must not send anything.
 *
 * Returns 0n whenever a solver transfer must NOT be made.
 */
export function getSafeSolverForwardAmount(
  liveBalance: bigint,
  totalFeeUnits: bigint,
  expectedNetUnits: bigint
): bigint {
  if (liveBalance <= totalFeeUnits) return 0n;
  const net = liveBalance - totalFeeUnits;
  if (expectedNetUnits > 0n && net < (expectedNetUnits * 90n) / 100n) return 0n;
  return net;
}

// A broadcast solver forward with no receipt after this long is treated as dropped and may be retried.
const PENDING_FORWARD_STALE_MS = 10 * 60 * 1000;

/**
 * Safely parses `order.totalAmountIn` whether stored as integer atomic units or a legacy decimal string.
 */
export function parseExpectedAtomic(raw: string | undefined | null, decimals: number): bigint {
  try {
    const clean = (raw || "0").trim();
    if (!clean) return 0n;
    if (clean.includes(".")) {
      return parseUnits(clean, decimals);
    }
    const val = BigInt(clean);
    return val > 0n ? val : 0n;
  } catch {
    return 0n;
  }
}

/**
 * Checks whether an unconfirmed forwardTxHash has outlived the mempool drop window.
 * Uses immutable `forwardBroadcastAt` (never `lastAttemptAt`, which gets bumped on every claim/poll).
 */
export function isPendingForwardStale(
  order: Pick<ProxySwapOrder, "forwardBroadcastAt" | "createdAt">,
  now = Date.now()
): boolean {
  const broadcastAt = Number(order.forwardBroadcastAt || order.createdAt || 0);
  return broadcastAt > 0 && now - broadcastAt > PENDING_FORWARD_STALE_MS;
}

/**
 * Checks on-chain deposit on the proxy address and automatically executes
 * the upfront fee split and forward to Near Intents solvers.
 */
export async function checkAndForwardProxyDeposit(order: ProxySwapOrder): Promise<ProxySwapOrder> {
  if (order.fulfillmentMode === "INTERNAL_POOL") {
    return order;
  }

  if (
    order.status === "FORWARDED" ||
    order.status === "SETTLED" ||
    order.status === "FAILED" ||
    order.status === "REFUNDED" ||
    order.status === "REFUNDING" ||
    order.status === "REFUND_PENDING" ||
    order.status === "EXPIRED" ||
    order.status === "NEEDS_MANUAL_REVIEW" ||
    order.status === "RECOVERED"
  ) {
    return order;
  }

  // HARD DEADLINE GUARD: Never forward user funds to an expired upstream Solver quote!
  // Forwarding past quote deadline forces a slow multi-hour upstream solver refund.
  // (Orders that ALREADY have a broadcast forwardTxHash still proceed below to reconcile their receipt.)
  if (order.expiresAt && Date.now() > order.expiresAt && !order.forwardTxHash) {
    if (Date.now() > order.expiresAt + 60_000) {
      const hasFunds = await checkProxyDepositFundsTriState(order);
      if (hasFunds === false) {
        return (await updateProxySwapOrder(order.swapId, { status: "EXPIRED" })) || {
          ...order,
          status: "EXPIRED",
        };
      }
      if (hasFunds === true) {
        const claimedRefund = await claimOrderForRefund(order.swapId);
        if (claimedRefund) {
          const hadSystemFault = Boolean(
            claimedRefund.error &&
              /relayer|rpc|empty|rever|timeout|busy|unavailable|oracle|paused|velocity/i.test(
                claimedRefund.error
              )
          );
          const refundRes = await recoverProxyDeposit(claimedRefund.proxyDepositAddress, {
            action: "refund",
            chargeRefundGasFee: !hadSystemFault,
          }).catch((e: any) => ({ success: false, message: e?.message || "Auto-refund error", txHash: undefined }));
          if (refundRes.success) {
            return (await getProxyOrderBySwapId(order.swapId)) || {
              ...claimedRefund,
              status: "REFUNDED",
              refundTxHash: refundRes.txHash,
            };
          }
          return (
            (await updateProxySwapOrder(order.swapId, {
              status: "REFUND_PENDING",
              error: refundRes.message || "Expired deposit queued for automatic refund",
            })) || { ...claimedRefund, status: "REFUND_PENDING" }
          );
        }
      }
    }
    return order;
  }

  const normChain = normalizeChain(order.chain) || order.chain.toLowerCase();
  const lockKey = `${normChain}:${order.proxyDepositAddress.toLowerCase()}`;

  if (sweepLocks.has(lockKey)) {
    return order;
  }

  // Backoff / Cooldown: if a sweep attempt failed within the last 10 seconds,
  // do not repeatedly hammer the RPC on every 500ms status poll.
  if (order.lastAttemptAt && Date.now() - order.lastAttemptAt < 10_000 && order.error) {
    return order;
  }

  sweepLocks.add(lockKey);
  try {
    // ── 1. Solana Deposit Check ──
    if (normChain === "sol") {
      return await checkSolanaDeposit(order);
    }

    // ── 2. Litecoin Deposit Check ──
    if (normChain === "ltc") {
      return await checkLtcDeposit(order);
    }

    // ── 3. EVM Chains (Base, Arbitrum, Polygon, BSC) ──
    return await checkEvmDeposit(order);
  } finally {
    sweepLocks.delete(lockKey);
  }
}

/**
 * Normalizes order.fromAsset so chain prefixes ("BASE", "ARB", "BSC", "POLYGON", "V2_1")
 * always resolve to the canonical asset symbol ("ETH", "BNB", "POL", "USDC", "USDT", etc.).
 */
function normalizeOrderFromAsset(order: ProxySwapOrder): string {
  let upperSymbol = (order.fromAsset || "").toUpperCase();
  const pubOriginId = toPublicAssetId(order.originAssetId || "").toLowerCase();
  const allowedMatch = SWAP_ALLOWED_TOKENS.find(
    (t) => t.assetId.toLowerCase() === pubOriginId
  );
  if (allowedMatch) {
    upperSymbol = allowedMatch.symbol.toUpperCase();
  } else if (upperSymbol === "BASE" || upperSymbol === "ARB") {
    upperSymbol = "ETH";
  } else if (upperSymbol === "BSC") {
    upperSymbol = "BNB";
  } else if (upperSymbol === "POLYGON") {
    upperSymbol = "POL";
  } else if (upperSymbol === "V2_1") {
    upperSymbol = order.originAssetId?.includes("3hpYoaLtt8MP1Z2GH1U473DMRKgr") ? "USDT" : "USDC";
  }

  if (upperSymbol && order.fromAsset !== upperSymbol) {
    order.fromAsset = upperSymbol;
    updateProxySwapOrder(order.swapId, { fromAsset: upperSymbol }).catch(() => {});
  }
  return upperSymbol;
}

async function resolveLiveFeeDestination(order: ProxySwapOrder): Promise<{
  mode: "TREASURY" | "POOL";
  address: string;
  poolAssetKey: PoolAssetDefinition["assetKey"] | null;
}> {
  try {
    const { resolveSolverFeeDestination } = await import("./liquidityWallets");
    return await resolveSolverFeeDestination(order.originAssetId || order.fromAsset, order.chain);
  } catch {
    return {
      mode: "TREASURY",
      address: order.treasuryAddress || getTreasuryAddressForChain(order.chain),
      poolAssetKey: null,
    };
  }
}

async function recordSolverFeeInPool(params: {
  poolAssetKey: PoolAssetDefinition["assetKey"] | null;
  mode: "TREASURY" | "POOL";
  toAddress: string;
  amountAtomic: bigint;
  txHash: string;
  swapId: string;
  fromAddress: string;
}): Promise<void> {
  if (params.mode !== "POOL" || !params.poolAssetKey || params.amountAtomic <= 0n || !params.txHash) {
    return;
  }
  const def = POOL_SUPPORTED_ASSETS[params.poolAssetKey];
  if (!def) return;
  try {
    const { getLiveTokenPriceUsd } = await import("./priceService");
    const priceUsd = await getLiveTokenPriceUsd(def.symbol).catch(() => 0);
    const formatted = formatUnits(params.amountAtomic, def.decimals);
    const amountUsd = Math.round(Number(formatted) * (priceUsd || 0) * 10000) / 10000;
    await recordLiquidityTransfer({
      type: "SOLVER_FEE_IN",
      assetKey: def.assetKey,
      chain: def.chain,
      symbol: def.symbol,
      amountAtomic: params.amountAtomic.toString(),
      amountFormatted: Number(formatted).toFixed(Math.min(6, def.decimals)).replace(/\.?0+$/, "") || "0",
      amountUsd,
      txHash: params.txHash,
      explorerUrl: getExplorerTxUrl(def.chain, params.txHash),
      fromAddress: params.fromAddress,
      toAddress: params.toAddress,
      swapId: params.swapId,
      note: `Solver swap fee compounded into ${def.symbol} liquidity pool`,
    });
  } catch (err) {
    console.warn(`[ProxyForwarder] Failed recording SOLVER_FEE_IN for ${params.swapId}:`, err);
  }
}

/**
 * Handles EVM deposit detection, Case A (Native) and Case B (Stablecoins / ERC-20).
 */
async function checkEvmDeposit(order: ProxySwapOrder): Promise<ProxySwapOrder> {
  const publicClient = getPublicClientForChain(order.chain);
  const proxyAddress = getAddress(order.proxyDepositAddress as `0x${string}`);
  const solverAddress = getAddress(order.solverDepositAddress as `0x${string}`);
  const liveFeeDest = await resolveLiveFeeDestination(order);
  const treasuryAddress = getAddress(
    (liveFeeDest.address || order.treasuryAddress || CONTRACTS.TREASURY) as `0x${string}`
  );

  const { chain, key: chainKey } = getChainConfig(order.chain);

  const upperSymbol = normalizeOrderFromAsset(order);

  const isNative =
    upperSymbol === "ETH" ||
    upperSymbol === "BNB" ||
    upperSymbol === "POL" ||
    upperSymbol === "MATIC";

  if (isNative) {
    // ─── CASE A: Native Gas Token (ETH, BNB, POL) ───
    // Reconcile or guard against an already-broadcast forwardTxHash before checking deposit threshold
    if (order.forwardTxHash && order.forwardTxHash.startsWith("0x")) {
      const priorReceipt = await publicClient
        .getTransactionReceipt({ hash: order.forwardTxHash as `0x${string}` })
        .catch(() => null);
      if (priorReceipt?.status === "success") {
        const reconciled = await updateProxySwapOrder(order.swapId, {
          status: "FORWARDED",
          depositTxHash: order.feeTxHash || order.forwardTxHash,
          forwardTxHash: order.forwardTxHash,
          error: undefined,
        }).catch(() => null);
        return reconciled || order;
      }
      const isStalePending = !priorReceipt && isPendingForwardStale(order);
      if (!priorReceipt && !isStalePending) {
        return order;
      }
    }

    const balanceWei = await publicClient.getBalance({ address: proxyAddress });
    const expectedAtomic = parseExpectedAtomic(order.totalAmountIn, 18);

    // Minimum 90% threshold to tolerate slight gas fluctuations
    if (balanceWei < (expectedAtomic * 90n) / 100n || balanceWei === 0n) {
      return order; // Awaiting deposit
    }

    console.log(
      `[ProxyForwarder] Native deposit detected for order ${order.swapId}: ${formatUnits(balanceWei, 18)} ${upperSymbol}`
    );

    const claimedFwd = await claimOrderForForwarding(order.swapId);
    if (!claimedFwd) return order;
    if (order.paylinkId) {
      import("./paylinkStore")
        .then((m) => m.markPaylinkProcessing(order.paylinkId!, order.swapId))
        .catch(() => {});
    }

    let forwardTxHash = "";
    let feeTxHash = "";
    let hasFees = false;
    let totalFeeWei = 0n;
    let zkpayFeeWei = 0n;
    let partnerFeeWei = 0n;
    let netWei = 0n;

    try {
      const rawKey = getDecryptedProxyPrivateKey(order);
      const proxyAccount = privateKeyToAccount(rawKey);
      const walletClient = getWalletClientForChain(order.chain, proxyAccount);

      const nativeSymForPrice = chainKey === "polygon" ? "POL" : chainKey === "bsc" ? "BNB" : "ETH";
      const liveNativePrice = await getLiveTokenPriceUsd(nativeSymForPrice).catch(() => 0);
      const twoCentsWei = computeTwoCentsAtomic(nativeSymForPrice, 18, liveNativePrice);
      let fixedFeeWei = 0n;

      if (order.zkpayFeeBps !== undefined) {
        const zkpayPercentWei = (balanceWei * BigInt(order.zkpayFeeBps)) / 10000n;
        fixedFeeWei = twoCentsWei > 0n ? twoCentsWei : 0n;
        zkpayFeeWei = zkpayPercentWei + fixedFeeWei;
        if ((order.partnerFeeBps ?? 0) > 0) {
          partnerFeeWei = (balanceWei * BigInt(order.partnerFeeBps!)) / 10000n;
        }
      } else {
        fixedFeeWei = order.fixedFeeAmount ? BigInt(order.fixedFeeAmount) : 0n;
        zkpayFeeWei = (balanceWei * BigInt(order.feeAmount)) / expectedAtomic;
      }

      // 100% of all fees collected are swept to ZkPay Treasury on-chain.
      // Partner's share is credited off-chain upon swap completion.
      totalFeeWei = zkpayFeeWei + partnerFeeWei;
      hasFees = totalFeeWei > 0n && treasuryAddress.toLowerCase() !== solverAddress.toLowerCase();

      const feeData = await publicClient.estimateFeesPerGas().catch(() => null);
      const maxFee = feeData?.maxFeePerGas || (await publicClient.getGasPrice());
      const l1Buffer = (chainKey === "base" || chainKey === "arb") ? 600_000_000_000n : 10_000_000_000n;
      const gasLimit = hasFees ? 150_000n : 120_000n;
      const gasReserve = gasLimit * maxFee + l1Buffer;

      if (balanceWei <= gasReserve + totalFeeWei) {
        throw new Error("Remaining native balance too small to cover gas and fees.");
      }

      netWei = balanceWei - gasReserve - totalFeeWei;
      if (netWei <= 0n) {
        throw new Error("Net balance for solver is 0 after fees and gas reserve.");
      }

      if (hasFees) {
        // ── ATOMIC BUNDLE VIA MULTICALL3 ──
        // Solver transfer is Call #1 so Near Intents is funded immediately in the same block!
        const calls: { target: `0x${string}`; allowFailure: boolean; value: bigint; callData: `0x${string}` }[] = [];

        calls.push({
          target: solverAddress,
          allowFailure: false,
          value: netWei,
          callData: "0x",
        });

        // 100% of fees to Treasury
        calls.push({
          target: treasuryAddress,
          allowFailure: false,
          value: totalFeeWei,
          callData: "0x",
        });

        const totalToSend = netWei + totalFeeWei;

        try {
          forwardTxHash = await walletClient.writeContract({
            account: proxyAccount,
            address: MULTICALL3_ADDRESS,
            abi: MULTICALL3_ABI,
            functionName: "aggregate3Value",
            args: [calls],
            value: totalToSend,
            gas: gasLimit,
          });
          feeTxHash = forwardTxHash;
          console.log(`[ProxyForwarder] ✓ Atomic Multicall3 bundled native transfer (solver + fees): ${forwardTxHash}`);
        } catch (mcErr: any) {
          console.warn("[ProxyForwarder] Multicall3 aggregate3Value failed, falling back to sequential transfers:", mcErr?.message || mcErr);
          // Fallback: send solver first, then 100% fee to treasury
          forwardTxHash = await walletClient.sendTransaction({
            account: proxyAccount,
            to: solverAddress,
            value: netWei,
            gas: 120_000n,
          });
          notifyNearIntentsDepositSubmit(order.solverDepositAddress, forwardTxHash).catch(() => {});

          feeTxHash = await walletClient.sendTransaction({
            account: proxyAccount,
            to: treasuryAddress,
            value: totalFeeWei,
            gas: 120_000n,
          }).catch(() => "");
        }
      } else {
        // Direct transfer to solver (no fees)
        forwardTxHash = await walletClient.sendTransaction({
          account: proxyAccount,
          to: solverAddress,
          value: netWei,
          gas: 120_000n,
        });
        console.log(`[ProxyForwarder] Direct solver forward broadcast: ${forwardTxHash}`);
      }

      // Persist forwardTxHash & immutable broadcast timestamp immediately after broadcast
      const broadcastTs = Date.now();
      await updateProxySwapOrder(order.swapId, {
        forwardTxHash,
        forwardBroadcastAt: broadcastTs,
        ...(feeTxHash ? { feeTxHash } : {}),
        lastAttemptAt: broadcastTs,
      }).catch(() => {});

      notifyNearIntentsDepositSubmit(order.solverDepositAddress, forwardTxHash).catch(() => {});

      let receipt: any = null;
      try {
        receipt = await publicClient.waitForTransactionReceipt({
          hash: forwardTxHash as `0x${string}`,
          timeout: 45_000,
        });
      } catch (rcptErr: any) {
        console.warn(`[ProxyForwarder] Waiting for receipt failed for tx ${forwardTxHash}:`, rcptErr?.message || rcptErr);
      }

      const isSuccess = receipt?.status === "success";
      if (!isSuccess) {
        if (receipt) {
          // Confirmed revert on-chain -> clear forwardTxHash and revert status so retry/expiry logic works safely
          console.error(
            `[ProxyForwarder] Native EVM transfer reverted for order ${order.swapId}, tx: ${forwardTxHash}, receipt status: ${receipt.status}`
          );
          const revertedOrder = await updateProxySwapOrder(order.swapId, {
            status: "PENDING_DEPOSIT",
            forwardTxHash: undefined,
            forwardBroadcastAt: undefined,
            feeTxHash: undefined,
            lastAttemptAt: Date.now(),
            error: `Native EVM transfer ${forwardTxHash} reverted on-chain.`,
          }).catch(() => null);
          return revertedOrder || order;
        }

        // Receipt timed out: check whether balance already left the proxy
        const postBal = await publicClient.getBalance({ address: proxyAddress }).catch(() => balanceWei);
        if (postBal >= (balanceWei * 20n) / 100n) {
          console.warn(
            `[ProxyForwarder] Native EVM transfer ${forwardTxHash} receipt pending confirmation for order ${order.swapId}. Preserving forwardTxHash and cooldown.`
          );
          const pendingOrder = await updateProxySwapOrder(order.swapId, {
            status: "PENDING_DEPOSIT",
            forwardTxHash,
            ...(feeTxHash ? { feeTxHash } : {}),
            lastAttemptAt: Date.now(),
            error: `Native EVM transfer ${forwardTxHash} awaiting receipt confirmation.`,
          }).catch(() => null);
          return pendingOrder || order;
        }
      }

      const updated = await updateProxySwapOrder(order.swapId, {
        status: "FORWARDED",
        totalAmountIn: balanceWei.toString(),
        netSwapAmount: netWei.toString(),
        feeAmount: (hasFees ? totalFeeWei : 0n).toString(),
        fixedFeeAmount: (hasFees ? fixedFeeWei : 0n).toString(),
        zkpayFeeAmount: (hasFees ? zkpayFeeWei : 0n).toString(),
        partnerFeeAmount: (hasFees ? partnerFeeWei : 0n).toString(),
        depositTxHash: feeTxHash || forwardTxHash,
        feeTxHash: hasFees ? feeTxHash || forwardTxHash : undefined,
        feeConfirmedOnChain: Boolean(hasFees && (feeTxHash || forwardTxHash)),
        forwardTxHash,
        lastAttemptAt: Date.now(),
        error: undefined,
      });

      return updated || order;
    } catch (nativeErr: any) {
      console.error(`[ProxyForwarder] Native EVM forward error for order ${order.swapId}:`, nativeErr?.message || nativeErr);
      const revertedOrder = await updateProxySwapOrder(order.swapId, {
        status: "PENDING_DEPOSIT",
        ...(forwardTxHash ? { forwardTxHash } : {}),
        ...(feeTxHash ? { feeTxHash } : {}),
        lastAttemptAt: Date.now(),
        error: `Native EVM forward error: ${nativeErr?.message || nativeErr}`,
      }).catch(() => null);
      return revertedOrder || order;
    }
  } else {
    // ─── CASE B: Stablecoins & ERC-20s (USDC, USDT) ───
    const tokenMap = CHAIN_TOKENS[chainKey] || {};
    let resolvedSymbol = upperSymbol;

    if (resolvedSymbol === "V2_1" || !tokenMap[resolvedSymbol]) {
      const pubOriginId = toPublicAssetId(order.originAssetId || "").toLowerCase();
      const found = SWAP_ALLOWED_TOKENS.find(
        (t) => t.assetId.toLowerCase() === pubOriginId
      );
      if (found) {
        resolvedSymbol = found.symbol.toUpperCase();
      } else if (order.originAssetId?.includes("3hpYoaLtt8MP1Z2GH1U473DMRKgr") || order.originAssetId?.toLowerCase().includes("usdt")) {
        resolvedSymbol = "USDT";
      } else if (order.originAssetId?.includes("qiStmoQJDQPTebaPjgx5VBxZv6L") || order.originAssetId?.includes("v2_1") || order.originAssetId?.toLowerCase().includes("usdc")) {
        resolvedSymbol = "USDC";
      }
    }

    let tokenAddress: `0x${string}` | undefined = tokenMap[resolvedSymbol] || tokenMap[upperSymbol];

    if (!tokenAddress && order.originAssetId.includes("0x")) {
      const match = order.originAssetId.match(/0x[a-fA-F0-9]{40}/);
      if (match) {
        tokenAddress = getAddress(match[0]);
      }
    }

    if (tokenAddress && order.fromAsset !== resolvedSymbol) {
      updateProxySwapOrder(order.swapId, { fromAsset: resolvedSymbol }).catch(() => {});
      order.fromAsset = resolvedSymbol;
    }

    if (!tokenAddress) {
      console.warn(`[ProxyForwarder] Unknown token contract for ${upperSymbol} on ${order.chain}`);
      return order;
    }

    // Check an already-broadcast forwardTxHash BEFORE claiming or advancing relayer gas
    if (order.forwardTxHash && order.forwardTxHash.startsWith("0x")) {
      const priorReceipt = await publicClient
        .getTransactionReceipt({ hash: order.forwardTxHash as `0x${string}` })
        .catch(() => null);
      if (!priorReceipt && !isPendingForwardStale(order)) {
        return order;
      }
      if (priorReceipt?.status === "reverted") {
        await updateProxySwapOrder(order.swapId, {
          status: "PENDING_DEPOSIT",
          forwardTxHash: undefined,
          forwardBroadcastAt: undefined,
          lastAttemptAt: Date.now(),
          error: `Prior ERC-20 forward ${order.forwardTxHash} reverted on-chain; ready to retry.`,
        }).catch(() => {});
        order.forwardTxHash = undefined;
        order.forwardBroadcastAt = undefined;
      }
    }

    const [tokenBalance, preDecimals] = await Promise.all([
      publicClient.readContract({
        address: tokenAddress,
        abi: ERC20_ABI,
        functionName: "balanceOf",
        args: [proxyAddress],
      }) as Promise<bigint>,
      publicClient
        .readContract({
          address: tokenAddress,
          abi: ERC20_ABI,
          functionName: "decimals",
        })
        .catch(() => (resolvedSymbol === "USDC" || resolvedSymbol === "USDT" ? 6 : 18)) as Promise<number>,
    ]);

    const expectedAtomic = parseExpectedAtomic(order.totalAmountIn, Number(preDecimals));

    if (tokenBalance < (expectedAtomic * 90n) / 100n || tokenBalance === 0n) {
      // Reconcile ONLY if the recorded forwardTxHash actually succeeded on-chain
      // and ONLY the small ZkPay fee (or 0 balance) remains in the proxy wallet.
      const expectedOrderFee = order.feeAmount ? BigInt(order.feeAmount) : (expectedAtomic * 3n) / 100n;
      const maxFeeCeiling = expectedOrderFee > 0n ? expectedOrderFee * 2n : (expectedAtomic * 20n) / 100n;

      let hasVerifiedForwardReceipt = false;
      if (order.forwardTxHash && order.forwardTxHash.startsWith("0x")) {
        const prevReceipt = await publicClient
          .getTransactionReceipt({ hash: order.forwardTxHash as `0x${string}` })
          .catch(() => null);
        if (prevReceipt && prevReceipt.status === "success") {
          hasVerifiedForwardReceipt = true;
        }
      }

      if (
        hasVerifiedForwardReceipt &&
        expectedAtomic > 0n &&
        tokenBalance <= maxFeeCeiling &&
        tokenBalance < (expectedAtomic * 35n) / 100n
      ) {
        console.log(
          `[ProxyForwarder] Reconciling order ${order.swapId}: verified forward ${order.forwardTxHash}, remaining fee=${tokenBalance.toString()} ${upperSymbol}.`
        );
        let feeTxHash = order.feeTxHash || "";
        let feeConfirmed = Boolean(order.feeConfirmedOnChain);
        if (tokenBalance > 0n) {
          try {
            const rawKey = getDecryptedProxyPrivateKey(order);
            const proxyAccount = privateKeyToAccount(rawKey);
            const walletClient = getWalletClientForChain(order.chain, proxyAccount);
            const feeRes = await sendResilientErc20Transfer({
              chainKey,
              publicClient,
              walletClient,
              proxyAccount,
              tokenAddress,
              to: treasuryAddress,
              amount: tokenBalance,
            });
            if (feeRes.txHash) {
              const feeReceipt = await publicClient
                .waitForTransactionReceipt({ hash: feeRes.txHash })
                .catch(() => null);
              if (feeReceipt && feeReceipt.status === "success") {
                feeTxHash = feeRes.txHash;
                feeConfirmed = true;
                console.log(
                  `[ProxyForwarder] ✓ Reconciled & swept remaining fee (${tokenBalance.toString()}) to ${liveFeeDest.mode}: ${feeRes.txHash}`
                );
                await recordSolverFeeInPool({
                  poolAssetKey: liveFeeDest.poolAssetKey,
                  mode: liveFeeDest.mode,
                  toAddress: treasuryAddress,
                  amountAtomic: tokenBalance,
                  txHash: feeRes.txHash,
                  swapId: order.swapId,
                  fromAddress: order.proxyDepositAddress,
                });
              }
            }
            await sweepProxyNativeDustToRelayer(
              chainKey,
              publicClient,
              walletClient,
              proxyAccount
            ).catch(() => {});
          } catch (reconcileErr) {
            console.warn(`[ProxyForwarder] Reconcile fee sweep warning for ${order.swapId}:`, reconcileErr);
          }
        }
        const updated = await updateProxySwapOrder(order.swapId, {
          status: "FORWARDED",
          ...(feeTxHash
            ? {
                feeTxHash,
                feeConfirmedOnChain: feeConfirmed,
                treasuryAddress,
                feeDestination: liveFeeDest.mode,
              }
            : {}),
        });
        return updated || order;
      }
      return order; // Awaiting deposit
    }

    console.log(
      `[ProxyForwarder] Token deposit detected for order ${order.swapId}: ${tokenBalance.toString()} ${upperSymbol} on ${order.chain}`
    );

    const claimedFwd = await claimOrderForForwarding(order.swapId);
    if (!claimedFwd) return order;
    if (order.paylinkId) {
      import("./paylinkStore")
        .then((m) => m.markPaylinkProcessing(order.paylinkId!, order.swapId))
        .catch(() => {});
    }

    try {
    const rawKey = getDecryptedProxyPrivateKey(order);
    const proxyAccount = privateKeyToAccount(rawKey);
    const tokenDecimals = Number(preDecimals) || (resolvedSymbol === "USDC" || resolvedSymbol === "USDT" ? 6 : 18);

    const isStable = upperSymbol === "USDC" || upperSymbol === "USDT";
    const twoCentsUnits = isStable && tokenDecimals >= 2 ? 2n * 10n ** BigInt(tokenDecimals - 2) : 0n;
    let fixedFeeUnits = 0n;
    let zkpayFeeUnits = 0n;
    let partnerFeeUnits = 0n;

    if (order.zkpayFeeBps !== undefined) {
      const zkpayPercentUnits = (tokenBalance * BigInt(order.zkpayFeeBps)) / 10000n;
      fixedFeeUnits = isStable ? twoCentsUnits : 0n;
      zkpayFeeUnits = zkpayPercentUnits + fixedFeeUnits;
      if ((order.partnerFeeBps ?? 0) > 0) {
        partnerFeeUnits = (tokenBalance * BigInt(order.partnerFeeBps!)) / 10000n;
      }
    } else {
      fixedFeeUnits = order.fixedFeeAmount ? BigInt(order.fixedFeeAmount) : 0n;
      zkpayFeeUnits = (tokenBalance * BigInt(order.feeAmount)) / expectedAtomic;
    }

    const totalFeeUnits = zkpayFeeUnits + partnerFeeUnits;
    if (tokenBalance <= totalFeeUnits) {
      throw new Error("Token deposit too small to cover fees.");
    }

    const netTokenUnits = tokenBalance - totalFeeUnits;

    // Check if eligible for gasless EIP-3009 transfer
    const isGaslessEligible =
      EIP3009_USDC[chainKey] &&
      tokenAddress.toLowerCase() === EIP3009_USDC[chainKey].toLowerCase();

    if (isGaslessEligible) {
      // ── GASLESS PATH: Atomic Multicall3 or Single EIP-3009 ──
      const latestOrder = (await getProxyOrderBySwapId(order.swapId).catch(() => null)) || order;
      if (latestOrder.forwardTxHash && latestOrder.forwardTxHash.startsWith("0x")) {
        const priorReceipt = await publicClient
          .getTransactionReceipt({ hash: latestOrder.forwardTxHash as `0x${string}` })
          .catch(() => null);
        if (priorReceipt?.status === "success") {
          const reconciled = await updateProxySwapOrder(order.swapId, {
            status: "FORWARDED",
            totalAmountIn: tokenBalance.toString(),
            netSwapAmount: netTokenUnits.toString(),
            feeAmount: totalFeeUnits.toString(),
            fixedFeeAmount: fixedFeeUnits.toString(),
            zkpayFeeAmount: zkpayFeeUnits.toString(),
            partnerFeeAmount: partnerFeeUnits.toString(),
            depositTxHash: latestOrder.depositTxHash || latestOrder.forwardTxHash,
            feeTxHash: totalFeeUnits > 0n ? (latestOrder.feeTxHash || latestOrder.forwardTxHash) : undefined,
            feeConfirmedOnChain: totalFeeUnits > 0n,
            forwardTxHash: latestOrder.forwardTxHash,
            error: undefined,
          }).catch(() => null);
          return reconciled || latestOrder;
        }
        const isStalePending = !priorReceipt && isPendingForwardStale(latestOrder);
        if (!priorReceipt && !isStalePending) {
          return latestOrder;
        }
      }

      console.log(`[ProxyForwarder] Using atomic gasless EIP-3009 for USDC transfer on ${chainKey}`);

      const outputs: GaslessTransferOutput[] = [];
      // 1. Solver forward (First in list so Near Intents receives funds immediately!)
      outputs.push({ to: solverAddress, value: netTokenUnits });

      // 2. 100% of fees to Treasury
      const hasSeparateFeeOutput =
        totalFeeUnits > 0n && treasuryAddress.toLowerCase() !== solverAddress.toLowerCase();
      if (hasSeparateFeeOutput) {
        outputs.push({ to: treasuryAddress, value: totalFeeUnits });
      }

      let bundleTxHash = "";
      let gaslessFeeConfirmed = !hasSeparateFeeOutput;
      let fallthroughToStandardErc20 = false;
      try {
        const bundleRes = await executeBundledGaslessUsdcTransfers({
          proxyAccount,
          tokenAddress,
          outputs,
          chainKey,
          publicClient,
        });
        bundleTxHash = bundleRes.txHash;
        gaslessFeeConfirmed = hasSeparateFeeOutput ? bundleRes.feeConfirmed : false;
      } catch (gaslessErr: any) {
        const errMsg = String(gaslessErr?.message || gaslessErr);
        if (/confirmation timed out/i.test(errMsg)) {
          console.error(`[ProxyForwarder] Gasless USDC transfer timed out for order ${order.swapId}:`, errMsg);
          const revertedOrder = await updateProxySwapOrder(order.swapId, {
            status: "PENDING_DEPOSIT",
            lastAttemptAt: Date.now(),
            error: `Gasless USDC transfer failed: ${errMsg}`,
          }).catch(() => null);
          return revertedOrder || order;
        }
        console.warn(
          `[ProxyForwarder] Gasless USDC transfer failed for order ${order.swapId} on ${chainKey}, falling back to standard ERC-20:`,
          errMsg
        );
        fallthroughToStandardErc20 = true;
      }

      if (!fallthroughToStandardErc20) {
        const gaslessBroadcastTs = Date.now();
        await updateProxySwapOrder(order.swapId, {
          forwardTxHash: bundleTxHash,
          forwardBroadcastAt: gaslessBroadcastTs,
          lastAttemptAt: gaslessBroadcastTs,
        }).catch(() => {});

        notifyNearIntentsDepositSubmit(order.solverDepositAddress, bundleTxHash).catch(() => {});
        const bundleReceipt = await publicClient
          .waitForTransactionReceipt({ hash: bundleTxHash as `0x${string}`, timeout: 45_000 })
          .catch(() => null);

        if (bundleReceipt && bundleReceipt.status !== "success") {
          console.warn(
            `[ProxyForwarder] ✗ Gasless USDC transfer reverted on-chain (${bundleTxHash}) for order ${order.swapId}, falling back to standard ERC-20.`
          );
          await updateProxySwapOrder(order.swapId, {
            forwardTxHash: undefined,
            forwardBroadcastAt: undefined,
            lastAttemptAt: Date.now(),
          }).catch(() => {});
          order.forwardTxHash = undefined;
          order.forwardBroadcastAt = undefined;
          fallthroughToStandardErc20 = true;
        } else {
          if (!bundleReceipt) {
            const postBal = (await publicClient
              .readContract({
                address: tokenAddress,
                abi: ERC20_ABI,
                functionName: "balanceOf",
                args: [proxyAddress],
              })
              .catch(() => tokenBalance)) as bigint;
            if (postBal >= tokenBalance) {
              console.warn(`[ProxyForwarder] Gasless USDC transfer ${bundleTxHash} receipt pending confirmation for order ${order.swapId}.`);
              const pendingOrder = await updateProxySwapOrder(order.swapId, {
                status: "PENDING_DEPOSIT",
                forwardTxHash: bundleTxHash,
                lastAttemptAt: Date.now(),
                error: `Gasless USDC transfer ${bundleTxHash} awaiting receipt confirmation.`,
              }).catch(() => null);
              return pendingOrder || order;
            }
          }

          console.log(`[ProxyForwarder] ✓ Bundled gasless USDC transfer confirmed: ${bundleTxHash}`);

          if (hasSeparateFeeOutput && !gaslessFeeConfirmed) {
            console.warn(
              `[ProxyForwarder] Solver paid (${bundleTxHash}) for ${order.swapId}, but sequential fee transfer did not confirm; queuing fee reconciliation.`
            );
            const pendingFeeOrder = await updateProxySwapOrder(order.swapId, {
              status: "PENDING_DEPOSIT",
              forwardTxHash: bundleTxHash,
              forwardBroadcastAt: gaslessBroadcastTs,
              feeConfirmedOnChain: false,
              lastAttemptAt: Date.now(),
              error: "Solver funded; remaining USDC fee queued for automatic sweep.",
            }).catch(() => null);
            return pendingFeeOrder || order;
          }

          const updated = await updateProxySwapOrder(order.swapId, {
            status: "FORWARDED",
            totalAmountIn: tokenBalance.toString(),
            netSwapAmount: netTokenUnits.toString(),
            feeAmount: (gaslessFeeConfirmed ? totalFeeUnits : 0n).toString(),
            fixedFeeAmount: (gaslessFeeConfirmed ? fixedFeeUnits : 0n).toString(),
            zkpayFeeAmount: (gaslessFeeConfirmed ? zkpayFeeUnits : 0n).toString(),
            partnerFeeAmount: (gaslessFeeConfirmed ? partnerFeeUnits : 0n).toString(),
            depositTxHash: bundleTxHash,
            feeTxHash: gaslessFeeConfirmed ? bundleTxHash : undefined,
            feeConfirmedOnChain: gaslessFeeConfirmed,
            forwardTxHash: bundleTxHash,
            lastAttemptAt: Date.now(),
            error: undefined,
          });

          return updated || order;
        }
      }
    }

    // ── LEGACY PATH: Dynamic Live Gas advance to proxy (for USDT, DAI, etc.) ──
    const [nativeBalance, feeData, gasPrice] = await Promise.all([
      publicClient.getBalance({ address: proxyAddress }),
      publicClient.estimateFeesPerGas().catch(() => null),
      publicClient.getGasPrice(),
    ]);
    const rawMaxFee = feeData?.maxFeePerGas && feeData.maxFeePerGas > gasPrice ? feeData.maxFeePerGas : gasPrice;
    const minChainGasPrice = chainKey === "polygon" ? 40_000_000_000n : chainKey === "bsc" ? BSC_MIN_GAS_PRICE : 0n;
    const maxFee = rawMaxFee > minChainGasPrice ? rawMaxFee : minChainGasPrice;
    const nativeSym = chainKey === "polygon" ? "POL" : chainKey === "bsc" ? "BNB" : "ETH";

    const transfersCount = 2n;
    const calculatedGasNeeded = (maxFee * 95000n * transfersCount * 15n) / 10n;
    const minNeededFloor = chainKey === "polygon"
      ? parseUnits("0.01", 18)
      : (chainKey === "bsc" ? 0n : 35_000_000_000_000n);
    const gasNeeded = calculatedGasNeeded > minNeededFloor ? calculatedGasNeeded : minNeededFloor;

    if (nativeBalance < gasNeeded) {
      if ((claimedFwd.relayerGasAdvanceCount || 0) >= 2) {
        throw new Error(`Relayer gas advance limit reached for order ${order.swapId}.`);
      }
      const relayer = getRelayerWalletClientForChain(chainKey);
      const relayerNativeBal = await publicClient.getBalance({ address: relayer.account.address });
      const advanceAmount = gasNeeded - nativeBalance;

      assertSafeRelayerGasAdvance(chainKey, maxFee, advanceAmount);

      if (relayerNativeBal < advanceAmount) {
        throw new Error(`Relayer gas empty on ${chainKey.toUpperCase()}: needs ${advanceAmount} ${nativeSym}.`);
      }

      const relayerTxOverrides = await getChainRelayerTxOverrides(chainKey, publicClient);
      const fundTx = await relayer.sendTransaction({
        account: relayer.account,
        to: proxyAddress,
        value: advanceAmount,
        ...relayerTxOverrides,
      });
      await updateProxySwapOrder(order.swapId, {
        relayerGasAdvanceCount: (claimedFwd.relayerGasAdvanceCount || 0) + 1,
      }).catch(() => {});
      await publicClient.waitForTransactionReceipt({ hash: fundTx, timeout: 35_000 });
      console.log(`[ProxyForwarder] ✓ Live ${nativeSym} gas advance to proxy ${proxyAddress}: ${fundTx}`);
    }

    const walletClient = getWalletClientForChain(order.chain, proxyAccount);

    // 1. Transfer Net to Solver FIRST
    const remainingTokenBalance = (await publicClient.readContract({
      address: tokenAddress,
      abi: ERC20_ABI,
      functionName: "balanceOf",
      args: [proxyAddress],
    })) as bigint;

    if (remainingTokenBalance === 0n) {
      await updateProxySwapOrder(order.swapId, {
        status: "PENDING_DEPOSIT",
        lastAttemptAt: Date.now(),
      }).catch(() => {});
      return order;
    }

    // GUARD 1: never re-send if a solver forward was already broadcast and is pending or confirmed.
    const latestOrder = (await getProxyOrderBySwapId(order.swapId).catch(() => null)) || order;
    if (latestOrder.forwardTxHash && latestOrder.forwardTxHash.startsWith("0x")) {
      const priorReceipt = await publicClient
        .getTransactionReceipt({ hash: latestOrder.forwardTxHash as `0x${string}` })
        .catch(() => null);
      const isStalePending = !priorReceipt && isPendingForwardStale(latestOrder);
      if (priorReceipt?.status === "success") {
        await updateProxySwapOrder(order.swapId, {
          status: "FORWARDED",
          depositTxHash: latestOrder.depositTxHash || latestOrder.forwardTxHash,
          error: undefined,
        }).catch(() => {});
        return latestOrder;
      }
      if (!priorReceipt && !isStalePending) {
        await updateProxySwapOrder(order.swapId, {
          status: "PENDING_DEPOSIT",
        }).catch(() => {});
        return latestOrder;
      }
    }

    // GUARD 2: amount invariant - the fee portion can never be sent to the solver.
    const finalNetTokens = getSafeSolverForwardAmount(remainingTokenBalance, totalFeeUnits, netTokenUnits);

    if (finalNetTokens === 0n) {
      await updateProxySwapOrder(order.swapId, {
        status: "PENDING_DEPOSIT",
        lastAttemptAt: Date.now(),
      }).catch(() => {});
      return order;
    }

    const forwardRes = await sendResilientErc20Transfer({
      chainKey,
      publicClient,
      walletClient,
      proxyAccount,
      tokenAddress,
      to: solverAddress,
      amount: finalNetTokens,
    });

    if (!forwardRes.txHash) {
      console.warn(`[ProxyForwarder] Solver transfer failed:`, forwardRes.error);
      await updateProxySwapOrder(order.swapId, {
        status: "PENDING_DEPOSIT",
        lastAttemptAt: Date.now(),
        error: forwardRes.error,
      }).catch(() => {});
      return order;
    }

    const forwardTxHash = forwardRes.txHash;
    console.log(`[ProxyForwarder] Net token forward to solver broadcast FIRST: ${forwardTxHash}`);

    const legacyBroadcastTs = Date.now();
    await updateProxySwapOrder(order.swapId, {
      forwardTxHash,
      forwardBroadcastAt: legacyBroadcastTs,
      lastAttemptAt: legacyBroadcastTs,
    }).catch(() => {});

    const solverReceipt = await publicClient
      .waitForTransactionReceipt({ hash: forwardTxHash as `0x${string}`, timeout: 45_000 })
      .catch(() => null);

    if (solverReceipt && solverReceipt.status === "reverted") {
      await updateProxySwapOrder(order.swapId, {
        status: "PENDING_DEPOSIT",
        forwardTxHash: undefined,
        forwardBroadcastAt: undefined,
        lastAttemptAt: Date.now(),
        error: `Solver transfer transaction ${forwardTxHash} reverted on-chain.`,
      }).catch(() => {});
      return order;
    }

    if (!solverReceipt) {
      const postBalCheck = (await publicClient
        .readContract({
          address: tokenAddress,
          abi: ERC20_ABI,
          functionName: "balanceOf",
          args: [proxyAddress],
        })
        .catch(() => remainingTokenBalance)) as bigint;
      if (postBalCheck >= remainingTokenBalance) {
        await updateProxySwapOrder(order.swapId, {
          status: "PENDING_DEPOSIT",
          lastAttemptAt: Date.now(),
        }).catch(() => {});
        return order;
      }
    }

    // Confirmed on-chain: checkpoint status & forwardTxHash (feeConfirmedOnChain remains false until fee tx confirms)
    await updateProxySwapOrder(order.swapId, {
      status: "FORWARDED",
      depositTxHash: forwardTxHash,
      forwardTxHash,
      feeConfirmedOnChain: false,
      error: undefined,
    }).catch(() => {});

    notifyNearIntentsDepositSubmit(order.solverDepositAddress, forwardTxHash).catch(() => {});
    console.log(`[ProxyForwarder] ✓ Solver forward confirmed on-chain: ${forwardTxHash}`);

    // 2. Transfer 100% of fees to Treasury
    let feeTxHash = "";
    let feeConfirmed = false;
    if (totalFeeUnits > 0n && treasuryAddress.toLowerCase() !== solverAddress.toLowerCase()) {
      try {
        const remainingBal = (await publicClient.readContract({
          address: tokenAddress,
          abi: ERC20_ABI,
          functionName: "balanceOf",
          args: [proxyAddress],
        })) as bigint;
        const feeToSend = remainingBal >= totalFeeUnits ? totalFeeUnits : remainingBal;
        if (feeToSend > 0n) {
          const feeRes = await sendResilientErc20Transfer({
            chainKey,
            publicClient,
            walletClient,
            proxyAccount,
            tokenAddress,
            to: treasuryAddress,
            amount: feeToSend,
          });
          if (feeRes.txHash) {
            console.log(`[ProxyForwarder] Token fee transfer to Treasury broadcast: ${feeRes.txHash}`);
            const feeReceipt = await publicClient
              .waitForTransactionReceipt({ hash: feeRes.txHash as `0x${string}` })
              .catch(() => null);
            if (feeReceipt && feeReceipt.status === "success") {
              feeTxHash = feeRes.txHash;
              feeConfirmed = true;
              console.log(`[ProxyForwarder] ✓ Token fee confirmed on-chain to Treasury: ${feeTxHash}`);
            } else {
              console.warn(`[ProxyForwarder] ✗ Token fee transfer unconfirmed/reverted: ${feeRes.txHash}`);
            }
          }
        }
      } catch (feeErr) {
        console.error("[ProxyForwarder] Token fee transfer error:", feeErr);
      }
    }

    // 4. Sweep leftover native gas dust back to relayer
    await sweepProxyNativeDustToRelayer(chainKey, publicClient, walletClient, proxyAccount);

    const updated = await updateProxySwapOrder(order.swapId, {
      status: "FORWARDED",
      totalAmountIn: tokenBalance.toString(),
      netSwapAmount: netTokenUnits.toString(),
      feeAmount: (feeConfirmed ? totalFeeUnits : 0n).toString(),
      fixedFeeAmount: (feeConfirmed ? fixedFeeUnits : 0n).toString(),
      zkpayFeeAmount: (feeConfirmed ? zkpayFeeUnits : 0n).toString(),
      partnerFeeAmount: (feeConfirmed ? partnerFeeUnits : 0n).toString(),
      treasuryAddress,
      feeDestination: liveFeeDest.mode,
      depositTxHash: feeTxHash || forwardTxHash,
      feeTxHash,
      feeConfirmedOnChain: feeConfirmed,
      forwardTxHash,
    });

    if (feeConfirmed && feeTxHash) {
      await recordSolverFeeInPool({
        poolAssetKey: liveFeeDest.poolAssetKey,
        mode: liveFeeDest.mode,
        toAddress: treasuryAddress,
        amountAtomic: totalFeeUnits,
        txHash: feeTxHash,
        swapId: order.swapId,
        fromAddress: order.proxyDepositAddress,
      });
    }

    return updated || order;
    } catch (evmTokenErr: any) {
      console.error(`[ProxyForwarder] EVM token forward error for ${order.swapId}:`, evmTokenErr?.message || evmTokenErr);
      const reverted = await updateProxySwapOrder(order.swapId, {
        status: "PENDING_DEPOSIT",
        lastAttemptAt: Date.now(),
        error: `EVM token forward error: ${evmTokenErr?.message || evmTokenErr}`,
      }).catch(() => null);
      return reverted || order;
    }
  }
}

function to32Bytes(buf: Buffer): Buffer {
  if (buf.length === 32) return buf;
  if (buf.length < 32) {
    const out = Buffer.alloc(32);
    buf.copy(out, 32 - buf.length);
    return out;
  }
  return buf.subarray(buf.length - 32);
}

async function fetchSolanaRpc(method: string, params: any[]): Promise<any> {
  return fetchResilientSolanaRpc(method, params);
}

// ─── Solana constants ───
// 1 signature = 5,000 lamports base fee (no priority fee).
const SOLANA_NETWORK_FEE = 5000n;
// Rent-exempt minimum for a 0-data System account. After any transaction, every touched
// account must hold either 0 lamports or >= this amount, otherwise the runtime rejects
// the whole transaction with InsufficientFundsForRent.
const SOLANA_RENT_EXEMPT_MIN = 890_880n;
// Below this the deposit is treated as "not arrived yet".
const SOLANA_MIN_SWEEP_LAMPORTS = 50_000n;

function isSolanaBase58Address(addr?: string | null): boolean {
  if (!addr) return false;
  const clean = addr.trim();
  if (clean.startsWith("0x")) return false;
  return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(clean);
}

interface SolanaTransferOutput {
  toBase58: string;
  lamports: bigint;
}

/**
 * Builds, signs (Ed25519), and broadcasts a native Solana transaction with ONE
 * System Program transfer instruction PER output (any number of outputs).
 * - Duplicate recipients are merged, zero outputs dropped.
 * - Preflight simulation is ENABLED, so rent/balance errors are rejected by the RPC
 *   before broadcast instead of landing on-chain as failed transactions.
 */
export async function sendSolanaMultiTransfer(params: {
  fromPubkeyBase58: string;
  fromPrivKeyHex: string;
  outputs: SolanaTransferOutput[];
}): Promise<string> {
  const fromKey = params.fromPubkeyBase58.trim();

  const merged = new Map<string, bigint>();
  for (const o of params.outputs) {
    const to = (o.toBase58 || "").trim();
    if (o.lamports <= 0n || to === fromKey) continue;
    if (!isSolanaBase58Address(to)) {
      throw new Error(`Invalid Solana recipient address: '${to}'`);
    }
    merged.set(to, (merged.get(to) || 0n) + o.lamports);
  }
  if (merged.size === 0) {
    throw new Error("No valid Solana transfer outputs to send.");
  }

  const bhResult = await fetchSolanaRpc("getLatestBlockhash", [{ commitment: "confirmed" }]);
  const blockhash = bhResult?.value?.blockhash;
  if (!blockhash) {
    throw new Error("Failed to retrieve latest Solana blockhash.");
  }

  const recipients = Array.from(merged.entries());
  if (recipients.length > 32) {
    throw new Error(`Solana multi-transfer output count (${recipients.length}) exceeds safe bound.`);
  }

  // Account keys: [signer/payer (0), ...recipients (writable, unsigned), SystemProgram (readonly, last)]
  const accountKeys: Buffer[] = [
    to32Bytes(decodeBase58(fromKey)),
    ...recipients.map(([to]) => to32Bytes(decodeBase58(to))),
    Buffer.alloc(32), // 11111111111111111111111111111111 (System Program)
  ];
  const programIndex = accountKeys.length - 1;

  const instructions: Buffer[] = recipients.map(([, lamports], i) => {
    const data = Buffer.alloc(12);
    data.writeUInt32LE(2, 0); // SystemInstruction::Transfer
    data.writeBigUInt64LE(lamports, 4);
    return Buffer.concat([
      Buffer.from([programIndex]),
      Buffer.from([2, 0, i + 1]), // 2 accounts: from(0), to(i+1)
      Buffer.from([12]),
      data,
    ]);
  });

  // Header: 1 required signature, 0 readonly signed, 1 readonly unsigned (System Program)
  // Counts are < 128 so each compact-u16 length fits in one byte.
  const message = Buffer.concat([
    Buffer.from([1, 0, 1]),
    Buffer.from([accountKeys.length]),
    ...accountKeys,
    to32Bytes(decodeBase58(blockhash)),
    Buffer.from([instructions.length]),
    ...instructions,
  ]);

  const cleanHex = params.fromPrivKeyHex.replace(/^0x/, "");
  const rawPrivSeed = Buffer.from(cleanHex, "hex").subarray(0, 32);
  const privKeyObj = crypto.createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), rawPrivSeed]),
    format: "der",
    type: "pkcs8",
  });
  const signature = crypto.sign(null, message, privKeyObj);

  const wireTxBase64 = Buffer.concat([Buffer.from([1]), signature, message]).toString("base64");

  const txSignature = await fetchSolanaRpc("sendTransaction", [
    wireTxBase64,
    {
      encoding: "base64",
      skipPreflight: false, // simulate first: reject rent / balance errors before broadcast
      preflightCommitment: "confirmed",
      maxRetries: 5,
    },
  ]);

  console.log(
    `[ProxyForwarder] Solana tx broadcast (${recipients.length} transfer(s)): ${txSignature} :: ` +
      recipients.map(([to, l]) => `${l} -> ${to}`).join(", ")
  );
  return txSignature;
}

/**
 * Polls signature status until confirmed. Throws if the transaction failed on-chain.
 * Returns "timeout" if not confirmed within the window (preflight already passed).
 */
export async function waitForSolanaSignature(
  signature: string,
  timeoutMs = 20_000
): Promise<"confirmed" | "timeout"> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    let status: any = null;
    try {
      const res = await fetchSolanaRpc("getSignatureStatuses", [[signature], { searchTransactionHistory: false }]);
      status = res?.value?.[0] || null;
    } catch {
      // transient RPC failure — keep polling
    }
    if (status) {
      if (status.err) {
        throw new Error(`Solana transaction ${signature} failed on-chain: ${JSON.stringify(status.err)}`);
      }
      if (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized") {
        return "confirmed";
      }
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  return "timeout";
}

/**
 * Backwards-compatible wrapper (used by the recovery / refund paths).
 */
async function sendSolanaTransfer(params: {
  fromPubkeyBase58: string;
  fromPrivKeyHex: string;
  toPubkeyBase58: string;
  transferLamports: bigint;
  feeRecipientBase58?: string | null;
  feeLamports?: bigint;
  partnerRecipientBase58?: string | null;
  partnerLamports?: bigint;
}): Promise<string> {
  const outputs: SolanaTransferOutput[] = [
    { toBase58: params.toPubkeyBase58, lamports: params.transferLamports },
  ];
  if (params.feeRecipientBase58 && (params.feeLamports ?? 0n) > 0n) {
    outputs.push({ toBase58: params.feeRecipientBase58, lamports: params.feeLamports! });
  }
  if (params.partnerRecipientBase58 && (params.partnerLamports ?? 0n) > 0n) {
    outputs.push({ toBase58: params.partnerRecipientBase58, lamports: params.partnerLamports! });
  }
  return sendSolanaMultiTransfer({
    fromPubkeyBase58: params.fromPubkeyBase58,
    fromPrivKeyHex: params.fromPrivKeyHex,
    outputs,
  });
}

/**
 * Handles Solana proxy deposit balance checking and executes real on-chain forward.
 */
async function checkSolanaDeposit(order: ProxySwapOrder): Promise<ProxySwapOrder> {
  try {
    // Reconcile or guard against an already-broadcast Solana forwardTxHash before sending a second tx
    if (order.forwardTxHash && !order.forwardTxHash.startsWith("0x")) {
      const priorRes = await fetchSolanaRpc("getSignatureStatuses", [
        [order.forwardTxHash],
        { searchTransactionHistory: true },
      ]).catch(() => null);
      const priorSt = priorRes?.value?.[0];
      if (priorSt && !priorSt.err && (priorSt.confirmationStatus === "confirmed" || priorSt.confirmationStatus === "finalized")) {
        const reconciled = await updateProxySwapOrder(order.swapId, {
          status: "FORWARDED",
          depositTxHash: order.depositTxHash || order.forwardTxHash,
          error: undefined,
        }).catch(() => null);
        return reconciled || order;
      }
      const isStalePending = !priorSt && isPendingForwardStale(order);
      if (!priorSt?.err && !isStalePending) {
        return order;
      }
    }

    const balanceRes = await fetchSolanaRpc("getBalance", [order.proxyDepositAddress, { commitment: "confirmed" }]);
    const lamports = BigInt(balanceRes?.value || 0);
    // Exact Solana transaction fee: 1 signature = 5,000 lamports (0.000005 SOL)
    // CRITICAL: On Solana, an account must have either >= 890,880 lamports (rent-exempt) OR exactly 0 lamports.
    // Setting network fee to exactly 5,000 lamports ensures 0 lamports remain, cleanly closing the proxy account without rent errors.
    const SOLANA_NETWORK_FEE = 5000n;

    const expectedAtomic = parseExpectedAtomic(order.totalAmountIn, 9);

    // Await deposit if balance is zero or cannot cover network gas fee (~5000 lamports).
    if (lamports <= SOLANA_NETWORK_FEE) {
      return order; // Awaiting deposit
    }

    // 90% threshold (matching EVM + 3.5% FLEX_INPUT buffer) so exchange withdrawal fee deductions forward cleanly.
    if (expectedAtomic > 0n) {
      const minRequiredLamports = (expectedAtomic * 90n) / 100n;
      if (lamports < minRequiredLamports) {
        return order; // Awaiting real deposit
      }
    }

    // On Solana, an uninitialized recipient (such as Near Intents single-use solver address)
    // CANNOT receive less than 890,880 lamports (~$0.13) without failing simulation with InsufficientFundsForRent.
    if (lamports < SOLANA_RENT_EXEMPT_MIN + SOLANA_NETWORK_FEE) {
      try {
        const solverBalRes = await fetchSolanaRpc("getBalance", [order.solverDepositAddress]);
        const solverBal = BigInt(solverBalRes?.value || 0);
        if (solverBal < SOLANA_RENT_EXEMPT_MIN) {
          return order; // Awaiting full deposit
        }
      } catch {
        return order;
      }
    }

    console.log(
      `[ProxyForwarder] Solana deposit detected for order ${order.swapId}: ${lamports} lamports (address: ${order.proxyDepositAddress})`
    );

    const claimedFwd = await claimOrderForForwarding(order.swapId);
    if (!claimedFwd) return order;
    if (order.paylinkId) {
      import("./paylinkStore")
        .then((m) => m.markPaylinkProcessing(order.paylinkId!, order.swapId))
        .catch(() => {});
    }

    const privKeyHex = getDecryptedProxyPrivateKey(order);

    const liveSolPrice = await getLiveTokenPriceUsd("SOL").catch(() => 0);
    const twoCentsLamports = computeTwoCentsAtomic("SOL", 9, liveSolPrice);
    let fixedFeeLamports = 0n;
    let zkpayFeeLamports = 0n;
    let partnerFeeLamports = 0n;

    if (order.zkpayFeeBps !== undefined) {
      const zkpayPercentLamports = (lamports * BigInt(order.zkpayFeeBps)) / 10000n;
      fixedFeeLamports = twoCentsLamports > 0n ? twoCentsLamports : 0n;
      zkpayFeeLamports = zkpayPercentLamports + fixedFeeLamports;
      if ((order.partnerFeeBps ?? 0) > 0) {
        partnerFeeLamports = (lamports * BigInt(order.partnerFeeBps!)) / 10000n;
      }
    } else if (order.feeAmount && expectedAtomic > 0n) {
      fixedFeeLamports = order.fixedFeeAmount ? BigInt(order.fixedFeeAmount) : 0n;
      zkpayFeeLamports = (lamports * BigInt(order.feeAmount)) / expectedAtomic;
    }

    // Solana Rent-Exemption & Address Validation:
    // On Solana, a newly created account (or one with 0 balance) CANNOT receive less than 890,880 lamports (~$0.13).
    // If a fee is below 890,880 lamports, or if the recipient is invalid/uninitialized,
    // we roll the fee into the solver transfer so the proxy account is cleanly emptied to EXACTLY 0 lamports.
    const isSolanaAddr = (addr?: string | null) => {
      if (!addr) return false;
      const clean = addr.trim();
      if (clean.startsWith("0x")) return false;
      return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(clean);
    };

    const feeNotes: string[] = [];

    const totalFeeLamports = zkpayFeeLamports + partnerFeeLamports;
    let effectiveZkpayFee = 0n;
    const effectivePartnerFee = 0n;
    const liveFeeDest = await resolveLiveFeeDestination(order);
    let solTreasury = liveFeeDest.address || order.treasuryAddress || getTreasuryAddressForChain("sol");
    let effectiveFeeDestMode = liveFeeDest.mode;
    let effectivePoolAssetKey = liveFeeDest.poolAssetKey;

    if (
      solTreasury &&
      isSolanaAddr(solTreasury) &&
      solTreasury.trim() !== order.proxyDepositAddress.trim() &&
      solTreasury.trim() !== order.solverDepositAddress.trim() &&
      totalFeeLamports > 0n
    ) {
      if (totalFeeLamports >= SOLANA_RENT_EXEMPT_MIN) {
        effectiveZkpayFee = totalFeeLamports;
      } else {
        const checkRentExempt = async (addr: string): Promise<boolean | null> => {
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              const res = await fetchSolanaRpc("getBalance", [
                addr.trim(),
                { commitment: "confirmed" },
              ]);
              return BigInt(res?.value || 0) >= SOLANA_RENT_EXEMPT_MIN;
            } catch {}
          }
          return null;
        };

        const primaryOk = await checkRentExempt(solTreasury);
        if (primaryOk === true) {
          effectiveZkpayFee = totalFeeLamports;
        } else {
          // If POOL hot wallet ran below rent-exempt minimum, fall back to Cold SOL Treasury so fees are never lost
          const coldSol = getTreasuryAddressForChain("sol");
          if (
            coldSol &&
            isSolanaAddr(coldSol) &&
            coldSol.trim() !== solTreasury.trim() &&
            coldSol.trim() !== order.proxyDepositAddress.trim() &&
            coldSol.trim() !== order.solverDepositAddress.trim() &&
            (await checkRentExempt(coldSol)) === true
          ) {
            solTreasury = coldSol.trim();
            effectiveFeeDestMode = "TREASURY";
            effectivePoolAssetKey = null;
            effectiveZkpayFee = totalFeeLamports;
          } else {
            feeNotes.push(
              `Treasury fee (${totalFeeLamports} lamports) rolled into solver transfer (${
                primaryOk === null ? "RPC check failed" : "below rent threshold"
              })`
            );
          }
        }
      }
    }

    // CRITICAL: The total lamports leaving the proxy account MUST equal (lamports - SOLANA_NETWORK_FEE).
    // Any fee that is not routed to Treasury is given to Solver.
    // This GUARANTEES the remaining balance in proxy account is EXACTLY 0 LAMPORTS (never stuck with dust).
    const solverLamports = lamports - SOLANA_NETWORK_FEE - effectiveZkpayFee;

    if (solverLamports <= 0n) {
      throw new Error(`Solana deposit (${lamports} lamports) too small to cover 5,000 lamport network fee.`);
    }

    console.log(
      `[ProxyForwarder] Sweeping SOL: ${solverLamports} -> Solver (${order.solverDepositAddress}), ${effectiveZkpayFee} -> Treasury (${solTreasury}), 5000 fee. Residual balance = 0 lamports.`
    );

    const txHash = await sendSolanaTransfer({
      fromPubkeyBase58: order.proxyDepositAddress,
      fromPrivKeyHex: privKeyHex,
      toPubkeyBase58: order.solverDepositAddress,
      transferLamports: solverLamports,
      feeRecipientBase58: effectiveZkpayFee > 0n ? solTreasury : null,
      feeLamports: effectiveZkpayFee,
      partnerRecipientBase58: null,
      partnerLamports: 0n,
    });

    // Persist forwardTxHash & immutable broadcast timestamp BEFORE awaiting confirmation
    const solBroadcastTs = Date.now();
    await updateProxySwapOrder(order.swapId, {
      forwardTxHash: txHash,
      forwardBroadcastAt: solBroadcastTs,
      lastAttemptAt: solBroadcastTs,
    }).catch(() => {});

    notifyNearIntentsDepositSubmit(order.solverDepositAddress, txHash).catch(() => {});

    const confirmStatus = await waitForSolanaSignature(txHash, 25_000);
    if (confirmStatus === "confirmed") {
      console.log(`[ProxyForwarder] ✓ Solana transfer confirmed on-chain: ${txHash}`);
      // Re-notify 1Click now that the Solana transaction is finalized in a block
      notifyNearIntentsDepositSubmit(order.solverDepositAddress, txHash).catch(() => {});
    } else {
      const postBalRes = await fetchSolanaRpc("getBalance", [
        order.proxyDepositAddress,
        { commitment: "confirmed" },
      ]).catch(() => null);
      // Fail safe: if getBalance RPC fails, assume funds are still in proxy instead of falsely marking FORWARDED
      const postLamports =
        postBalRes && postBalRes.value !== undefined ? BigInt(postBalRes.value || 0) : lamports;
      if (postLamports > SOLANA_NETWORK_FEE) {
        console.warn(
          `[ProxyForwarder] Solana transfer ${txHash} timed out and proxy still holds ${postLamports} lamports; keeping PENDING_DEPOSIT for reconciliation.`
        );
        const pendingOrder = await updateProxySwapOrder(order.swapId, {
          status: "PENDING_DEPOSIT",
          forwardTxHash: txHash,
          forwardBroadcastAt: solBroadcastTs,
          lastAttemptAt: Date.now(),
          error: `Solana forward tx ${txHash} awaiting confirmation (will retry if dropped).`,
        });
        return pendingOrder || order;
      }
      console.log(`[ProxyForwarder] Solana transfer ${txHash} broadcast accepted and proxy balance emptied.`);
      notifyNearIntentsDepositSubmit(order.solverDepositAddress, txHash).catch(() => {});
    }

    const updated = await updateProxySwapOrder(order.swapId, {
      status: "FORWARDED",
      totalAmountIn: lamports.toString(),
      netSwapAmount: solverLamports.toString(),
      feeAmount: effectiveZkpayFee.toString(),
      fixedFeeAmount: (effectiveZkpayFee > 0n ? fixedFeeLamports : 0n).toString(),
      zkpayFeeAmount: (effectiveZkpayFee > 0n ? zkpayFeeLamports : 0n).toString(),
      partnerFeeAmount: (effectiveZkpayFee > 0n ? partnerFeeLamports : 0n).toString(),
      treasuryAddress: solTreasury,
      feeDestination: effectiveFeeDestMode,
      depositTxHash: txHash,
      feeTxHash: (effectiveZkpayFee > 0n || effectivePartnerFee > 0n) ? txHash : undefined,
      feeConfirmedOnChain: effectiveZkpayFee > 0n,
      forwardTxHash: txHash,
      feeNote: feeNotes.length > 0 ? feeNotes.join("; ") : undefined,
      lastAttemptAt: Date.now(),
      error: undefined,
    });

    if (effectiveZkpayFee > 0n) {
      await recordSolverFeeInPool({
        poolAssetKey: effectivePoolAssetKey,
        mode: effectiveFeeDestMode,
        toAddress: solTreasury,
        amountAtomic: effectiveZkpayFee,
        txHash,
        swapId: order.swapId,
        fromAddress: order.proxyDepositAddress,
      });
    }

    return updated || order;
  } catch (err: any) {
    console.error("[ProxyForwarder] Solana balance/sweep error:", err);
    // Revert status to PENDING_DEPOSIT and record error message with lastAttemptAt so backoff prevents flapping
    await updateProxySwapOrder(order.swapId, {
      status: "PENDING_DEPOSIT",
      lastAttemptAt: Date.now(),
      error: `Solana sweep error: ${err?.message || err}`,
    }).catch(() => {});
  }

  return order;
}

/**
 * Handles Litecoin proxy deposit balance checking and executes real on-chain UTXO sweep.
 */
async function checkLtcDeposit(order: ProxySwapOrder): Promise<ProxySwapOrder> {
  try {
    const { getLtcBalanceAndUtxos, sweepLtcDeposit, LTC_DUST_THRESHOLD_SATOSHIS } = await import("./ltcClient");
    const { balanceSatoshis, confirmedBalanceSatoshis, confirmedUtxos } = await getLtcBalanceAndUtxos(
      order.proxyDepositAddress
    );

    // Reconcile or guard against an already-broadcast LTC forwardTxHash
    if (order.forwardTxHash && !order.forwardTxHash.startsWith("0x")) {
      if (balanceSatoshis <= 5000n && confirmedBalanceSatoshis <= 5000n) {
        const reconciled = await updateProxySwapOrder(order.swapId, {
          status: "FORWARDED",
          depositTxHash: order.depositTxHash || order.forwardTxHash,
          error: undefined,
        }).catch(() => null);
        return reconciled || order;
      }
      if (!isPendingForwardStale(order)) {
        return order;
      }
    }

    const expectedAtomic = parseExpectedAtomic(order.totalAmountIn, 8);

    // Strict >= 1 confirmation requirement: prevents 0-conf RBF double-spend + partner credit theft
    const minThreshold = expectedAtomic > 0n ? (expectedAtomic * 80n) / 100n : 5000n;
    if (
      confirmedUtxos.length === 0 ||
      confirmedBalanceSatoshis <= 5000n ||
      (expectedAtomic > 0n && confirmedBalanceSatoshis < minThreshold)
    ) {
      if (balanceSatoshis >= minThreshold && balanceSatoshis > 5000n && order.status === "PENDING_DEPOSIT") {
        const detected = await updateProxySwapOrder(order.swapId, { status: "DETECTED" }).catch(() => null);
        if (order.paylinkId) {
          import("./paylinkStore")
            .then((m) => m.markPaylinkProcessing(order.paylinkId!, order.swapId))
            .catch(() => {});
        }
        return detected || { ...order, status: "DETECTED" };
      }
      return order; // Awaiting 1 confirmation
    }

    console.log(
      `[ProxyForwarder] Confirmed LTC deposit detected for order ${order.swapId}: ${confirmedBalanceSatoshis} satoshis (${confirmedUtxos.length} confirmed UTXOs on ${order.proxyDepositAddress})`
    );

    const claimedFwd = await claimOrderForForwarding(order.swapId);
    if (!claimedFwd) return order;
    if (order.paylinkId) {
      import("./paylinkStore")
        .then((m) => m.markPaylinkProcessing(order.paylinkId!, order.swapId))
        .catch(() => {});
    }

    const privKeyHex = getDecryptedProxyPrivateKey(order);

    const liveLtcPrice = await getLiveTokenPriceUsd("LTC").catch(() => 0);
    const twoCentsSats = computeTwoCentsAtomic("LTC", 8, liveLtcPrice);
    let fixedFeeSats = 0n;
    let zkpayFeeSats = 0n;
    let partnerFeeSats = 0n;

    if (order.zkpayFeeBps !== undefined) {
      const zkpayPercentSats = (confirmedBalanceSatoshis * BigInt(order.zkpayFeeBps)) / 10000n;
      fixedFeeSats = twoCentsSats > 0n ? twoCentsSats : 0n;
      zkpayFeeSats = zkpayPercentSats + fixedFeeSats;
      if ((order.partnerFeeBps ?? 0) > 0) {
        partnerFeeSats = (confirmedBalanceSatoshis * BigInt(order.partnerFeeBps!)) / 10000n;
      }
    } else if (order.feeAmount && expectedAtomic > 0n) {
      fixedFeeSats = order.fixedFeeAmount ? BigInt(order.fixedFeeAmount) : 0n;
      zkpayFeeSats = (confirmedBalanceSatoshis * BigInt(order.feeAmount)) / expectedAtomic;
    }

    const totalFeeSats = zkpayFeeSats + partnerFeeSats;
    const liveFeeDest = await resolveLiveFeeDestination(order);
    const ltcTreasury = liveFeeDest.address || order.treasuryAddress || getTreasuryAddressForChain("ltc");

    const txHash = await sweepLtcDeposit({
      proxyAddress: order.proxyDepositAddress,
      privKeyHex,
      solverAddress: order.solverDepositAddress,
      treasuryAddress: ltcTreasury,
      partnerAddress: undefined,
      zkpayFeeSatoshis: totalFeeSats,
      partnerFeeSatoshis: 0n,
      confirmedOnly: true,
    });

    notifyNearIntentsDepositSubmit(order.solverDepositAddress, txHash).catch(() => {});

    const dustLimit = LTC_DUST_THRESHOLD_SATOSHIS || 5460n;
    const hasFeeOutput = totalFeeSats >= dustLimit;
    const ltcBroadcastTs = Date.now();

    const updated = await updateProxySwapOrder(order.swapId, {
      status: "FORWARDED",
      totalAmountIn: confirmedBalanceSatoshis.toString(),
      feeAmount: (hasFeeOutput ? totalFeeSats : 0n).toString(),
      fixedFeeAmount: (hasFeeOutput ? fixedFeeSats : 0n).toString(),
      zkpayFeeAmount: (hasFeeOutput ? zkpayFeeSats : 0n).toString(),
      partnerFeeAmount: (hasFeeOutput ? partnerFeeSats : 0n).toString(),
      treasuryAddress: ltcTreasury,
      feeDestination: liveFeeDest.mode,
      depositTxHash: txHash,
      feeTxHash: hasFeeOutput ? txHash : undefined,
      feeConfirmedOnChain: hasFeeOutput,
      forwardTxHash: txHash,
      forwardBroadcastAt: ltcBroadcastTs,
      lastAttemptAt: ltcBroadcastTs,
      error: undefined,
    });

    if (hasFeeOutput) {
      await recordSolverFeeInPool({
        poolAssetKey: liveFeeDest.poolAssetKey,
        mode: liveFeeDest.mode,
        toAddress: ltcTreasury,
        amountAtomic: totalFeeSats,
        txHash,
        swapId: order.swapId,
        fromAddress: order.proxyDepositAddress,
      });
    }

    return updated || order;
  } catch (err: any) {
    console.error("[ProxyForwarder] LTC balance/sweep error:", err);
    await updateProxySwapOrder(order.swapId, {
      status: order.status === "DETECTED" ? "DETECTED" : "PENDING_DEPOSIT",
      error: `LTC sweep error: ${err?.message || err}`,
      lastAttemptAt: Date.now(),
    }).catch(() => {});
  }

  return order;
}

export interface TokenBalanceInfo {
  symbol: string;
  address: string;
  balanceFormatted: string;
  rawBalance: string;
  decimals: number;
  isExpected: boolean;
}

export interface ProxyBalanceReport {
  swapId: string;
  chain: string;
  proxyDepositAddress: string;
  orderStatus: string;
  createdAt: number;
  expiresAt: number;
  refundTo: string;
  solverDepositAddress: string;
  fromAsset: string;
  toAsset: string;
  expectedAmount: string;
  hasMismatchedTokens: boolean;
  mismatchedWarning?: string;
  nativeBalance: {
    symbol: string;
    balanceFormatted: string;
    rawBalance: string;
    hasGas: boolean;
  };
  tokens: TokenBalanceInfo[];
}

export function getExplorerTxUrl(chain: string, txHash: string): string {
  const c = normalizeChain(chain);
  if (c === "sol") return `https://solscan.io/tx/${txHash}`;
  if (c === "ltc") return `https://blockchair.com/litecoin/transaction/${txHash}`;
  if (c === "polygon") return `https://polygonscan.com/tx/${txHash}`;
  if (c === "arb") return `https://arbiscan.io/tx/${txHash}`;
  if (c === "bsc") return `https://bscscan.com/tx/${txHash}`;
  if (c === "eth") return `https://etherscan.io/tx/${txHash}`;
  return `https://basescan.org/tx/${txHash}`;
}

/**
 * Inspects all on-chain balances (native gas + ERC-20 tokens) across a proxy deposit address.
 * Automatically scans known tokens to detect mismatched deposits (e.g. USDC sent when USDT was selected).
 */
export async function inspectProxyDepositBalances(
  addressOrSwapId: string,
  customTokenAddress?: string
): Promise<{ success: boolean; report?: ProxyBalanceReport; message?: string }> {
  const query = addressOrSwapId.trim();
  const order =
    (await getProxyOrderByAddress(query)) ||
    (await getProxyOrderBySwapId(query));

  if (!order) {
    return { success: false, message: `No proxy order found for '${query}'.` };
  }

  const normChain = normalizeChain(order.chain) || order.chain.toLowerCase();
  const upperSymbol = normalizeOrderFromAsset(order);

  // 1. SOLANA
  if (normChain === "sol") {
    let lamports = 0n;
    try {
      const balanceRes = await fetchSolanaRpc("getBalance", [order.proxyDepositAddress]);
      lamports = BigInt(balanceRes?.value || 0);
    } catch (e) {
      console.warn("[Inspect] Solana balance query warning:", e);
    }
    const formatted = (Number(lamports) / 1e9).toFixed(6);

    return {
      success: true,
      report: {
        swapId: order.swapId,
        chain: order.chain,
        proxyDepositAddress: order.proxyDepositAddress,
        orderStatus: order.status,
        createdAt: order.createdAt,
        expiresAt: order.expiresAt,
        refundTo: order.refundTo,
        solverDepositAddress: order.solverDepositAddress,
        fromAsset: order.fromAsset,
        toAsset: order.toAsset,
        expectedAmount: order.totalAmountFormatted || "0",
        hasMismatchedTokens: false,
        nativeBalance: {
          symbol: "SOL",
          balanceFormatted: formatted,
          rawBalance: lamports.toString(),
          hasGas: lamports > 5000n,
        },
        tokens: [],
      },
    };
  }

  // 1.5 LITECOIN
  if (normChain === "ltc") {
    let balanceSatoshis = 0n;
    try {
      const { getLtcBalanceAndUtxos } = await import("./ltcClient");
      const res = await getLtcBalanceAndUtxos(order.proxyDepositAddress);
      balanceSatoshis = res.balanceSatoshis;
    } catch (e) {
      console.warn("[Inspect] LTC balance query warning:", e);
    }
    const formatted = (Number(balanceSatoshis) / 1e8).toFixed(8);

    return {
      success: true,
      report: {
        swapId: order.swapId,
        chain: order.chain,
        proxyDepositAddress: order.proxyDepositAddress,
        orderStatus: order.status,
        createdAt: order.createdAt,
        expiresAt: order.expiresAt,
        refundTo: order.refundTo,
        solverDepositAddress: order.solverDepositAddress,
        fromAsset: order.fromAsset,
        toAsset: order.toAsset,
        expectedAmount: order.totalAmountFormatted || "0",
        hasMismatchedTokens: false,
        nativeBalance: {
          symbol: "LTC",
          balanceFormatted: formatted,
          rawBalance: balanceSatoshis.toString(),
          hasGas: balanceSatoshis > 3000n,
        },
        tokens: [],
      },
    };
  }

  // 2. EVM CHAINS (Base, Arbitrum, Polygon, BSC)
  const publicClient = getPublicClientForChain(order.chain);
  const nativeSymbol =
    normChain === "polygon" ? "POL" : normChain === "bsc" ? "BNB" : "ETH";

  let nativeWei = 0n;
  try {
    nativeWei = await publicClient.getBalance({
      address: order.proxyDepositAddress as `0x${string}`,
    });
  } catch (e) {
    console.warn("[Inspect] Native balance fetch error:", e);
  }

  const nativeFormatted = (Number(nativeWei) / 1e18).toFixed(6);
  const gasPrice = await publicClient.getGasPrice().catch(() => 1000000000n);
  const hasGas = nativeWei >= 21000n * gasPrice;

  // Build list of tokens to check
  const tokensToCheck = new Map<string, { symbol: string; address: `0x${string}` }>();
  const chainTokens = CHAIN_TOKENS[normChain] || {};
  for (const [sym, addr] of Object.entries(chainTokens)) {
    tokensToCheck.set(addr.toLowerCase(), { symbol: sym, address: addr });
  }

  // If order's originAssetId specifies a contract address, add it
  if (order.originAssetId.includes("0x")) {
    const match = order.originAssetId.match(/0x[a-fA-F0-9]{40}/);
    if (match) {
      const addr = getAddress(match[0]);
      if (!tokensToCheck.has(addr.toLowerCase())) {
        tokensToCheck.set(addr.toLowerCase(), { symbol: upperSymbol, address: addr });
      }
    }
  }

  // If custom token address passed
  if (customTokenAddress && isAddress(customTokenAddress.trim())) {
    const addr = getAddress(customTokenAddress.trim());
    if (!tokensToCheck.has(addr.toLowerCase())) {
      tokensToCheck.set(addr.toLowerCase(), { symbol: "CUSTOM", address: addr });
    }
  }

  const tokenList: TokenBalanceInfo[] = [];
  let hasMismatchedTokens = false;
  let mismatchedWarning = "";

  for (const { symbol, address } of tokensToCheck.values()) {
    try {
      const [rawBal, decimals, dynSymbol] = await Promise.all([
        publicClient.readContract({
          address,
          abi: ERC20_ABI,
          functionName: "balanceOf",
          args: [order.proxyDepositAddress as `0x${string}`],
        }) as Promise<bigint>,
        publicClient.readContract({
          address,
          abi: ERC20_ABI,
          functionName: "decimals",
        }).catch(() => 6) as Promise<number>,
        publicClient.readContract({
          address,
          abi: ERC20_ABI,
          functionName: "symbol",
        }).catch(() => symbol) as Promise<string>,
      ]);

      const formatted = formatUnits(rawBal, decimals);
      const isExpected =
        dynSymbol.toUpperCase() === upperSymbol || symbol.toUpperCase() === upperSymbol;

      if (rawBal > 0n && !isExpected) {
        hasMismatchedTokens = true;
        mismatchedWarning = `Mismatched deposit detected! Order expected ${upperSymbol}, but found ${formatted} ${dynSymbol} on ${order.chain}.`;
      }

      tokenList.push({
        symbol: dynSymbol || symbol,
        address,
        balanceFormatted: formatted,
        rawBalance: rawBal.toString(),
        decimals,
        isExpected,
      });
    } catch {
      // ignore
    }
  }

  return {
    success: true,
    report: {
      swapId: order.swapId,
      chain: order.chain,
      proxyDepositAddress: order.proxyDepositAddress,
      orderStatus: order.status,
      createdAt: order.createdAt,
      expiresAt: order.expiresAt,
      refundTo: order.refundTo,
      solverDepositAddress: order.solverDepositAddress,
      fromAsset: order.fromAsset,
      toAsset: order.toAsset,
      expectedAmount: order.totalAmountFormatted || "0",
      hasMismatchedTokens,
      mismatchedWarning: hasMismatchedTokens ? mismatchedWarning : undefined,
      nativeBalance: {
        symbol: nativeSymbol,
        balanceFormatted: nativeFormatted,
        rawBalance: nativeWei.toString(),
        hasGas,
      },
      tokens: tokenList,
    },
  };
}

export interface RecoverResult {
  success: boolean;
  message: string;
  txHash?: string;
  order?: ProxySwapOrder | null;
  recoveredAmount?: string;
  destination?: string;
  explorerUrl?: string;
}

export interface RecoverOptions {
  action?: "forward" | "refund" | "custom";
  customRecipient?: string;
  tokenAddress?: string; // "native" or specific 0x... address
  tokenType?: "native" | "token" | "auto";
  amount?: string;
  allowFromPayingOut?: boolean;
  allowFromForwarded?: boolean;
  adminOverride?: boolean;
  chargeRefundGasFee?: boolean; // Deduct ~$0.02 gas-recovery fee on user-fault ERC-20 refunds; false (free) for our-end faults
}

/**
 * Permanent emergency recovery function for any stuck deposit across Solana or EVM chains.
 * Can sweep funds directly to Near Intents solver address, refund 100% to the user,
 * or manually transfer to ANY custom destination address entered by admin.
 * Supports sweeping native gas or any ERC-20 token (even mismatched tokens).
 */
export async function recoverProxyDeposit(
  addressOrSwapId: string,
  options?: RecoverOptions
): Promise<RecoverResult> {
  const query = addressOrSwapId.trim();
  const order =
    (await getProxyOrderByAddress(query)) ||
    (await getProxyOrderBySwapId(query));

  if (!order) {
    return {
      success: false,
      message: `No proxy order found for '${query}'.`,
    };
  }

  const normChain = normalizeChain(order.chain) || order.chain.toLowerCase();
  const lockKey = `${normChain}:${order.proxyDepositAddress.toLowerCase()}`;

  if (sweepLocks.has(lockKey)) {
    // Wait up to 3 seconds if an active background check is finishing
    for (let waitIdx = 0; waitIdx < 15; waitIdx++) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      if (!sweepLocks.has(lockKey)) break;
    }
  }

  if (sweepLocks.has(lockKey)) {
    return {
      success: false,
      message: `A sweep or recovery is already in progress for ${order.proxyDepositAddress}. Please retry in a few seconds.`,
      order,
    };
  }

  sweepLocks.add(lockKey);
  try {
    const action = options?.action || "forward";
    const claimedRec = await claimOrderForRecovery(order.swapId, {
      allowFromPayingOut: options?.allowFromPayingOut,
      allowFromForwarded: options?.allowFromForwarded,
      adminOverride: options?.adminOverride,
    });
    if (!claimedRec && !options?.adminOverride && order.status !== "REFUNDING") {
      return {
        success: false,
        message: `Order ${order.swapId} is currently locked or in terminal state (${order.status}).`,
        order,
      };
    }

    if (action === "refund" && !options?.adminOverride) {
      if (order.status === "SETTLED" || order.status === "REFUNDED") {
        return {
          success: false,
          message: `Refusing automated refund on ${order.status} order ${order.swapId}.`,
          order,
        };
      }
      if (order.status === "PAYING_OUT" && !options?.allowFromPayingOut) {
        return {
          success: false,
          message: `Order ${order.swapId} is currently PAYING_OUT; automated refund blocked.`,
          order,
        };
      }
    }

    // Determine recipient destination address
    let destination = options?.customRecipient?.trim();
    if (!destination) {
      destination = action === "refund" ? order.refundTo : order.solverDepositAddress;
    }

  // 1. SOLANA RECOVERY
  if (normChain === "sol") {
    const balanceRes = await fetchSolanaRpc("getBalance", [order.proxyDepositAddress]);
    const lamports = BigInt(balanceRes?.value || 0);
    const MIN_NETWORK_FEE = 5000n;

    if (lamports <= MIN_NETWORK_FEE) {
      return {
        success: false,
        message: `Proxy address has insufficient balance to sweep (${lamports} lamports). Funds may have already been swept.`,
        order,
      };
    }

    const privKeyHex = getDecryptedProxyPrivateKey(order);

    let totalFeeLamports = 0n;
    if (action === "forward") {
      let parsedTotal = 0n;
      try {
        const clean = (order.totalAmountIn || "0").trim();
        parsedTotal = clean.includes(".") ? parseUnits(clean, 9) : BigInt(clean);
      } catch {}
      if (order.feeAmount && parsedTotal > 0n) {
        totalFeeLamports = (lamports * BigInt(order.feeAmount)) / parsedTotal;
      } else if (order.zkpayFeeBps !== undefined) {
        const totalBps = BigInt(order.zkpayFeeBps) + BigInt(order.partnerFeeBps || 0);
        totalFeeLamports = (lamports * totalBps) / 10000n;
      }
    }

    const SOLANA_RENT_EXEMPT_MIN = 890_880n;
    const liveFeeDest = action === "forward" ? await resolveLiveFeeDestination(order) : null;
    const solTreasury = liveFeeDest?.address || order.treasuryAddress || getTreasuryAddressForChain("sol");
    let effectiveTreasuryFee = 0n;
    if (action === "forward" && totalFeeLamports > 0n && solTreasury && solTreasury.trim() !== destination.trim()) {
      if (totalFeeLamports >= SOLANA_RENT_EXEMPT_MIN) {
        effectiveTreasuryFee = totalFeeLamports;
      } else {
        try {
          const treasuryBalRes = await fetchSolanaRpc("getBalance", [solTreasury.trim()]);
          if (BigInt(treasuryBalRes?.value || 0) >= SOLANA_RENT_EXEMPT_MIN) {
            effectiveTreasuryFee = totalFeeLamports;
          }
        } catch {
          effectiveTreasuryFee = 0n;
        }
      }
    }
    const solverLamports = (action === "forward")
      ? lamports - MIN_NETWORK_FEE - effectiveTreasuryFee
      : lamports - MIN_NETWORK_FEE;

    const txHash = await sendSolanaTransfer({
      fromPubkeyBase58: order.proxyDepositAddress,
      fromPrivKeyHex: privKeyHex,
      toPubkeyBase58: destination,
      transferLamports: solverLamports,
      feeRecipientBase58: effectiveTreasuryFee > 0n ? solTreasury : null,
      feeLamports: effectiveTreasuryFee,
    });

    if (action === "forward") {
      notifyNearIntentsDepositSubmit(destination, txHash).catch(() => {});
    }

    const updated = await updateProxySwapOrder(order.swapId, {
      status: action === "refund" ? "REFUNDED" : action === "custom" ? "RECOVERED" : "FORWARDED",
      ...(action === "refund"
        ? {
            refundTxHash: txHash,
            feeCredited: true,
            feeAmount: "0",
            zkpayFeeAmount: "0",
            partnerFeeAmount: "0",
            feeConfirmedOnChain: false,
            error: `Refunded to ${destination}`,
          }
        : action === "custom"
        ? {
            forwardTxHash: txHash,
            feeCredited: true,
            feeAmount: "0",
            zkpayFeeAmount: "0",
            partnerFeeAmount: "0",
            feeConfirmedOnChain: false,
          }
        : {
            forwardTxHash: txHash,
            forwardBroadcastAt: Date.now(),
            treasuryAddress: solTreasury,
            feeDestination: liveFeeDest?.mode || "TREASURY",
            feeTxHash: effectiveTreasuryFee > 0n ? txHash : undefined,
            feeConfirmedOnChain: effectiveTreasuryFee > 0n,
            totalAmountIn: lamports.toString(),
            netSwapAmount: solverLamports.toString(),
            feeAmount: effectiveTreasuryFee.toString(),
            ...(effectiveTreasuryFee === 0n
              ? { zkpayFeeAmount: "0", partnerFeeAmount: "0" }
              : {}),
          }),
    });

    if (action === "forward" && liveFeeDest && effectiveTreasuryFee > 0n) {
      await recordSolverFeeInPool({
        poolAssetKey: liveFeeDest.poolAssetKey,
        mode: liveFeeDest.mode,
        toAddress: solTreasury,
        amountAtomic: effectiveTreasuryFee,
        txHash,
        swapId: order.swapId,
        fromAddress: order.proxyDepositAddress,
      });
    }

    const explorerUrl = getExplorerTxUrl("sol", txHash);

    return {
      success: true,
      message: `Successfully forwarded ${solverLamports} lamports to ${destination}${effectiveTreasuryFee > 0n ? ` (+ fee ${effectiveTreasuryFee} lamports to ZkPay Treasury)` : ""}!`,
      txHash,
      order: updated,
      recoveredAmount: (Number(solverLamports) / 1e9).toFixed(6) + " SOL",
      destination,
      explorerUrl,
    };
  }

  // 1.5 LITECOIN RECOVERY
  if (normChain === "ltc") {
    const cleanLtcDest = destination?.trim() || "";
    const isValidLtc =
      /^(L[a-km-zA-HJ-NP-Z1-9]{26,33}|M[a-km-zA-HJ-NP-Z1-9]{26,33}|ltc1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{39,59})$/i.test(
        cleanLtcDest
      );
    if (!isValidLtc) {
      return {
        success: false,
        message: `Invalid LTC destination address: '${destination}'. Must be a valid Litecoin address (L, M, or ltc1).`,
        order,
      };
    }
    destination = cleanLtcDest;

    const { getLtcBalanceAndUtxos, sweepLtcDeposit } = await import("./ltcClient");
    const { balanceSatoshis, utxos } = await getLtcBalanceAndUtxos(order.proxyDepositAddress);
    const MINER_FEE_SATOSHIS = 1000n + 1500n * BigInt(Math.max(1, utxos.length));

    if (utxos.length === 0 || balanceSatoshis <= MINER_FEE_SATOSHIS) {
      return {
        success: false,
        message: `Proxy address has insufficient LTC balance to sweep (${balanceSatoshis} satoshis).`,
        order,
      };
    }

    const privKeyHex = getDecryptedProxyPrivateKey(order);

    let totalFeeSats = 0n;
    if (action === "forward") {
      const parsedTotal = parseExpectedAtomic(order.totalAmountIn, 8);
      if (order.feeAmount && parsedTotal > 0n) {
        totalFeeSats = (balanceSatoshis * BigInt(order.feeAmount)) / parsedTotal;
      } else if (order.zkpayFeeBps !== undefined) {
        const totalBps = BigInt(order.zkpayFeeBps) + BigInt(order.partnerFeeBps || 0);
        totalFeeSats = (balanceSatoshis * totalBps) / 10000n;
      }
    }

    const effectiveFeeSats = totalFeeSats >= 5460n ? totalFeeSats : 0n;
    const solverSats = (action === "forward")
      ? balanceSatoshis - MINER_FEE_SATOSHIS - effectiveFeeSats
      : balanceSatoshis - MINER_FEE_SATOSHIS;
    const liveLtcFeeDest = action === "forward" ? await resolveLiveFeeDestination(order) : null;
    const ltcRecTreasury = liveLtcFeeDest?.address || order.treasuryAddress || getTreasuryAddressForChain("ltc");

    const txHash = await sweepLtcDeposit({
      proxyAddress: order.proxyDepositAddress,
      privKeyHex,
      solverAddress: destination,
      treasuryAddress: ltcRecTreasury,
      zkpayFeeSatoshis: effectiveFeeSats,
      partnerFeeSatoshis: 0n,
    });

    if (action === "forward") {
      notifyNearIntentsDepositSubmit(destination, txHash).catch(() => {});
    }

    const updated = await updateProxySwapOrder(order.swapId, {
      status: action === "refund" ? "REFUNDED" : action === "custom" ? "RECOVERED" : "FORWARDED",
      ...(action === "refund"
        ? {
            refundTxHash: txHash,
            feeCredited: true,
            feeAmount: "0",
            zkpayFeeAmount: "0",
            partnerFeeAmount: "0",
            feeConfirmedOnChain: false,
            error: `Refunded to ${destination}`,
          }
        : action === "custom"
        ? {
            forwardTxHash: txHash,
            feeCredited: true,
            feeAmount: "0",
            zkpayFeeAmount: "0",
            partnerFeeAmount: "0",
            feeConfirmedOnChain: false,
          }
        : {
            forwardTxHash: txHash,
            forwardBroadcastAt: Date.now(),
            treasuryAddress: ltcRecTreasury,
            feeDestination: liveLtcFeeDest?.mode || "TREASURY",
            feeTxHash: effectiveFeeSats > 0n ? txHash : undefined,
            feeConfirmedOnChain: effectiveFeeSats > 0n,
            totalAmountIn: balanceSatoshis.toString(),
            netSwapAmount: solverSats.toString(),
            feeAmount: effectiveFeeSats.toString(),
            ...(effectiveFeeSats === 0n
              ? { zkpayFeeAmount: "0", partnerFeeAmount: "0" }
              : {}),
          }),
    });

    if (action === "forward" && liveLtcFeeDest && effectiveFeeSats > 0n) {
      await recordSolverFeeInPool({
        poolAssetKey: liveLtcFeeDest.poolAssetKey,
        mode: liveLtcFeeDest.mode,
        toAddress: ltcRecTreasury,
        amountAtomic: effectiveFeeSats,
        txHash,
        swapId: order.swapId,
        fromAddress: order.proxyDepositAddress,
      });
    }

    const explorerUrl = getExplorerTxUrl("ltc", txHash);

    return {
      success: true,
      message: `Successfully forwarded ${(Number(solverSats) / 1e8).toFixed(8)} LTC to ${destination}${effectiveFeeSats > 0n ? ` (+ fee ${(Number(effectiveFeeSats) / 1e8).toFixed(8)} LTC to ZkPay Treasury)` : ""}!`,
      txHash,
      order: updated,
      recoveredAmount: (Number(solverSats) / 1e8).toFixed(8) + " LTC",
      destination,
      explorerUrl,
    };
  }

  // 2. EVM RECOVERY (Base, Arbitrum, Polygon, BSC)
  if (!isAddress(destination)) {
    return {
      success: false,
      message: `Invalid EVM destination address: '${destination}'.`,
      order,
    };
  }
  const cleanDestination = getAddress(destination);

  const publicClient = getPublicClientForChain(order.chain);
  const privKeyHex = getDecryptedProxyPrivateKey(order);
  const proxyAccount = privateKeyToAccount(privKeyHex);
  const walletClient = getWalletClientForChain(order.chain, proxyAccount);

  const upperSymbol = normalizeOrderFromAsset(order);
  const isNative =
    upperSymbol === "ETH" ||
    upperSymbol === "BNB" ||
    upperSymbol === "POL" ||
    upperSymbol === "MATIC";

  const explicitNative =
    options?.tokenType === "native" ||
    options?.tokenAddress?.toLowerCase() === "native";

  const explicitToken =
    options?.tokenType === "token" ||
    (options?.tokenAddress && options.tokenAddress.toLowerCase() !== "native");

  const sweepNative = explicitNative || (!explicitToken && isNative);

  if (sweepNative) {
    const balanceWei = await publicClient.getBalance({ address: proxyAccount.address });
    const feeData = await publicClient.estimateFeesPerGas().catch(() => null);
    const gasPrice = await publicClient.getGasPrice().catch(() => 100_000_000n);
    const maxFee = feeData?.maxFeePerGas ? (feeData.maxFeePerGas * 120n) / 100n : (gasPrice * 120n) / 100n;
    const maxPriorityFee = feeData?.maxPriorityFeePerGas || (gasPrice > 1_000_000_000n ? 1_000_000_000n : gasPrice);

    // Dynamic gas limit: estimate gas for cleanDestination (e.g. smart contracts, EIP-7702 delegated accounts require > 21k gas)
    const estimatedGas = await publicClient
      .estimateGas({
        account: proxyAccount,
        to: cleanDestination,
        value: 1000n,
      })
      .catch(() => 45000n);
    const gasLimit = estimatedGas > 21000n ? (estimatedGas * 130n) / 100n : 45000n;

    // Critical: Base and Arbitrum are L2s that charge an L1 DA fee on top of execution gas.
    const l1DataReserve = (normChain === "base" || normChain === "arb") ? 600_000_000_000n : 10_000_000_000n;
    const totalGasReserve = (gasLimit * maxFee) + l1DataReserve;

    const treasuryAddress = getAddress((order.treasuryAddress || CONTRACTS.TREASURY) as `0x${string}`);
    let totalFeeWei = 0n;

    if (action === "forward") {
      let parsedTotal = 0n;
      try {
        const clean = (order.totalAmountIn || "0").trim();
        parsedTotal = clean.includes(".") ? parseUnits(clean, 18) : BigInt(clean);
      } catch {}
      if (order.feeAmount && parsedTotal > 0n) {
        totalFeeWei = (balanceWei * BigInt(order.feeAmount)) / parsedTotal;
      } else if (order.zkpayFeeBps !== undefined) {
        const totalBps = BigInt(order.zkpayFeeBps) + BigInt(order.partnerFeeBps || 0);
        totalFeeWei = (balanceWei * totalBps) / 10000n;
      }
    }

    const hasFees =
      action === "forward" &&
      totalFeeWei > 0n &&
      treasuryAddress.toLowerCase() !== cleanDestination.toLowerCase();

    const totalReserveAndFees = totalGasReserve + totalFeeWei;

    if (balanceWei <= totalReserveAndFees) {
      return {
        success: false,
        message: `Proxy address has insufficient native balance to sweep (${balanceWei} wei). Total gas and fees required: ${totalReserveAndFees} wei.`,
        order,
      };
    }

    const maxSweepable = balanceWei - totalReserveAndFees;
    let netSolverWei = maxSweepable;
    if (options?.amount) {
      const requested = parseUnits(options.amount, 18);
      if (requested <= 0n) {
        return { success: false, message: "Recovery amount must be greater than zero.", order };
      }
      netSolverWei = requested > maxSweepable ? maxSweepable : requested;
    }

    if (netSolverWei <= 0n) {
      return {
        success: false,
        message: `Calculated sweep amount is 0 wei after gas reserve and fees.`,
        order,
      };
    }

    let txHash: `0x${string}` = "0x";

    if (hasFees) {
      // ── ATOMIC BUNDLE VIA MULTICALL3 (1 SINGLE TX) ──
      try {
        const calls: { target: `0x${string}`; allowFailure: boolean; value: bigint; callData: `0x${string}` }[] = [];
        // 1. Solver (Call #1)
        calls.push({
          target: cleanDestination,
          allowFailure: false,
          value: netSolverWei,
          callData: "0x",
        });
        // 2. 100% of fees to Treasury
        if (totalFeeWei > 0n && treasuryAddress.toLowerCase() !== cleanDestination.toLowerCase()) {
          calls.push({
            target: treasuryAddress,
            allowFailure: false,
            value: totalFeeWei,
            callData: "0x",
          });
        }

        const totalBundleValue = netSolverWei + totalFeeWei;
        txHash = await walletClient.writeContract({
          account: proxyAccount,
          address: MULTICALL3_ADDRESS,
          abi: MULTICALL3_ABI,
          functionName: "aggregate3Value",
          args: [calls],
          value: totalBundleValue,
        });
        console.log(`[Recover] ✓ Atomic Multicall3 bundled native forward to solver + fees in 1 tx: ${txHash}`);
      } catch (bundleErr) {
        console.warn("[Recover] Multicall3 bundle failed, falling back to direct transfer:", bundleErr);
        const txParams: any = {
          account: proxyAccount,
          to: cleanDestination,
          value: netSolverWei,
          gas: gasLimit,
        };
        if (feeData?.maxFeePerGas) {
          txParams.maxFeePerGas = maxFee;
          txParams.maxPriorityFeePerGas = maxPriorityFee;
        } else {
          txParams.gasPrice = maxFee;
        }
        txHash = await walletClient.sendTransaction(txParams);
      }
    } else {
      const txParams: any = {
        account: proxyAccount,
        to: cleanDestination,
        value: netSolverWei,
        gas: gasLimit,
      };
      if (feeData?.maxFeePerGas) {
        txParams.maxFeePerGas = maxFee;
        txParams.maxPriorityFeePerGas = maxPriorityFee;
      } else {
        txParams.gasPrice = maxFee;
      }
      txHash = await walletClient.sendTransaction(txParams);
    }

    const nativeReceipt = await publicClient
      .waitForTransactionReceipt({ hash: txHash as `0x${string}`, timeout: 45_000 })
      .catch(() => null);

    if (!nativeReceipt || nativeReceipt.status !== "success") {
      const errMsg = nativeReceipt
        ? `Native transfer ${txHash} reverted on-chain (status: ${nativeReceipt.status}).`
        : `Native transfer ${txHash} confirmation timed out. Check explorer before retrying.`;
      await updateProxySwapOrder(order.swapId, {
        lastAttemptAt: Date.now(),
        error: errMsg,
      }).catch(() => {});
      return {
        success: false,
        message: errMsg,
        txHash,
        order,
        explorerUrl: getExplorerTxUrl(order.chain, txHash),
      };
    }

    if (action === "forward") {
      notifyNearIntentsDepositSubmit(cleanDestination, txHash).catch(() => {});
    }

    const updated = await updateProxySwapOrder(order.swapId, {
      status: action === "refund" ? "REFUNDED" : action === "custom" ? "RECOVERED" : "FORWARDED",
      ...(action === "refund"
        ? {
            refundTxHash: txHash,
            feeCredited: true,
            feeAmount: "0",
            zkpayFeeAmount: "0",
            partnerFeeAmount: "0",
            feeConfirmedOnChain: false,
            error: `Refunded to ${cleanDestination}`,
          }
        : action === "custom"
        ? {
            forwardTxHash: txHash,
            feeCredited: true,
            feeAmount: "0",
            zkpayFeeAmount: "0",
            partnerFeeAmount: "0",
            feeConfirmedOnChain: false,
          }
        : {
            forwardTxHash: txHash,
            feeTxHash: hasFees ? txHash : undefined,
            feeConfirmedOnChain: hasFees,
            totalAmountIn: balanceWei.toString(),
            netSwapAmount: netSolverWei.toString(),
            feeAmount: (hasFees ? totalFeeWei : 0n).toString(),
            ...(!hasFees ? { zkpayFeeAmount: "0", partnerFeeAmount: "0" } : {}),
          }),
    });

    const explorerUrl = getExplorerTxUrl(order.chain, txHash);

    return {
      success: true,
      message: `Successfully forwarded ${(Number(netSolverWei) / 1e18).toFixed(6)} native gas tokens to ${cleanDestination}${totalFeeWei > 0n ? ` (+ fee ${(Number(totalFeeWei) / 1e18).toFixed(6)} to ZkPay Treasury)` : ""}!`,
      txHash,
      order: updated,
      recoveredAmount: (Number(netSolverWei) / 1e18).toFixed(6),
      destination: cleanDestination,
      explorerUrl,
    };
  } else {
    // ERC-20 token sweep (Supports order's asset, explicit tokenAddress, or auto-detecting mismatched token)
    let tokenAddress: `0x${string}` | null = null;

    if (options?.tokenAddress && isAddress(options.tokenAddress)) {
      tokenAddress = getAddress(options.tokenAddress);
    } else {
      let resolvedUpper = upperSymbol;
      if (resolvedUpper === "V2_1") {
        resolvedUpper = order.originAssetId?.includes("3hpYoaLtt8MP1Z2GH1U473DMRKgr") ? "USDT" : "USDC";
      }
      tokenAddress = CHAIN_TOKENS[normChain]?.[resolvedUpper] || CHAIN_TOKENS[normChain]?.[upperSymbol] || null;
      if (!tokenAddress && order.originAssetId.includes("0x")) {
        const match = order.originAssetId.match(/0x[a-fA-F0-9]{40}/);
        if (match) tokenAddress = getAddress(match[0]);
      }

      // Auto-detect: if expected token has 0 balance, scan known tokens for any balance > 0
      if (!tokenAddress) {
        const candidateTokens = CHAIN_TOKENS[normChain] || {};
        for (const candidateAddr of Object.values(candidateTokens)) {
          const bal = (await publicClient
            .readContract({
              address: candidateAddr,
              abi: ERC20_ABI,
              functionName: "balanceOf",
              args: [proxyAccount.address],
            })
            .catch(() => 0n)) as bigint;

          if (bal > 0n) {
            tokenAddress = candidateAddr;
            break;
          }
        }
      }
    }

    if (!tokenAddress) {
      throw new Error(`Cannot resolve ERC-20 token address for ${order.fromAsset} on ${order.chain}. Please provide tokenAddress.`);
    }

    const [tokenBalance, decimals, tokenSymbol] = await Promise.all([
      publicClient.readContract({
        address: tokenAddress,
        abi: ERC20_ABI,
        functionName: "balanceOf",
        args: [proxyAccount.address],
      }) as Promise<bigint>,
      publicClient.readContract({
        address: tokenAddress,
        abi: ERC20_ABI,
        functionName: "decimals",
      }).catch(() => 6) as Promise<number>,
      publicClient.readContract({
        address: tokenAddress,
        abi: ERC20_ABI,
        functionName: "symbol",
      }).catch(() => upperSymbol) as Promise<string>,
    ]);

    if (tokenBalance === 0n) {
      return {
        success: false,
        message: `Proxy address has 0 ${tokenSymbol} token balance.`,
        order,
      };
    }

    const isStable = upperSymbol === "USDC" || upperSymbol === "USDT";
    const twoCentsUnits = isStable && decimals >= 2 ? 2n * 10n ** BigInt(decimals - 2) : 0n;

    let fixedFeeUnits = 0n;
    let zkpayFeeUnits = 0n;
    let partnerFeeUnits = 0n;
    let totalFeeUnits = 0n;
    const liveEvmRecFeeDest = action === "forward" ? await resolveLiveFeeDestination(order) : null;
    const treasuryAddress = getAddress(
      (liveEvmRecFeeDest?.address || order.treasuryAddress || CONTRACTS.TREASURY) as `0x${string}`
    );

    if (action === "forward") {
      let parsedTotal = 0n;
      try {
        const clean = (order.totalAmountIn || "0").trim();
        parsedTotal = clean.includes(".") ? parseUnits(clean, decimals) : BigInt(clean);
      } catch {}
      if (order.zkpayFeeBps !== undefined) {
        const zkpayPercentUnits = (tokenBalance * BigInt(order.zkpayFeeBps)) / 10000n;
        fixedFeeUnits = isStable ? twoCentsUnits : 0n;
        zkpayFeeUnits = zkpayPercentUnits + fixedFeeUnits;
        if ((order.partnerFeeBps ?? 0) > 0) {
          partnerFeeUnits = (tokenBalance * BigInt(order.partnerFeeBps!)) / 10000n;
        }
        totalFeeUnits = zkpayFeeUnits + partnerFeeUnits;
      } else if (order.feeAmount && parsedTotal > 0n) {
        // Preserve flat $0.02 fixedFeeAmount unscaled; scale only the percentage portion proportionally
        fixedFeeUnits = order.fixedFeeAmount ? BigInt(order.fixedFeeAmount) : 0n;
        const totalOrderFee = BigInt(order.feeAmount);
        const variableOrderFee = totalOrderFee > fixedFeeUnits ? totalOrderFee - fixedFeeUnits : 0n;
        const scaledVariableFee = (tokenBalance * variableOrderFee) / parsedTotal;
        zkpayFeeUnits = scaledVariableFee + fixedFeeUnits;
        totalFeeUnits = zkpayFeeUnits;
      }
    }
    const proxyNonce = await publicClient.getTransactionCount({ address: proxyAccount.address }).catch(() => 0);
    let expectedAtomic = 0n;
    try {
      const clean = (order.totalAmountIn || "0").trim();
      expectedAtomic = clean.includes(".") ? parseUnits(clean, decimals) : BigInt(clean);
    } catch {}
    const expectedOrderFee = order.feeAmount ? BigInt(order.feeAmount) : totalFeeUnits;
    const maxFeeCeiling = expectedOrderFee > 0n ? expectedOrderFee * 2n : totalFeeUnits * 2n;

    // CRITICAL GUARD:
    // Never treat the proxy balance as "only fee remaining" if the user's swap principal is still in the wallet!
    // Even if order.forwardTxHash was set or proxyNonce > 0 from a previously reverted transaction,
    // if tokenBalance > maxFeeCeiling, the solver was NOT paid and the principal is still in the proxy wallet.
    let hasVerifiedForwardTx = false;
    if (order.forwardTxHash && order.forwardTxHash.startsWith("0x")) {
      const prevReceipt = await publicClient
        .getTransactionReceipt({ hash: order.forwardTxHash as `0x${string}` })
        .catch(() => null);
      if (prevReceipt && prevReceipt.status === "success") {
        hasVerifiedForwardTx = true;
      }
    }

    const isBalanceOnlyFee =
      tokenBalance > 0n &&
      maxFeeCeiling > 0n &&
      tokenBalance <= maxFeeCeiling &&
      (expectedAtomic === 0n || tokenBalance < (expectedAtomic * 35n) / 100n);

    const isSolverAlreadyPaid = isBalanceOnlyFee && (hasVerifiedForwardTx || proxyNonce > 0);

    // If solver was ALREADY paid in an earlier verified transaction and ONLY the small platform fee remains in the proxy wallet,
    // sweep the remaining fee to ZkPay Treasury!
    if (action === "forward" && isSolverAlreadyPaid) {
      console.log(
        `[Recover] Solver already paid (tx=${order.forwardTxHash || "on-chain"}, nonce=${proxyNonce}) and only fee (${tokenBalance.toString()}) remains. Sweeping fee to ZkPay Treasury...`
      );

      const liveFeeBal = (await publicClient.readContract({
        address: tokenAddress,
        abi: ERC20_ABI,
        functionName: "balanceOf",
        args: [proxyAccount.address],
      })) as bigint;

      if (liveFeeBal === 0n) {
        const updated = await updateProxySwapOrder(order.swapId, { status: "FORWARDED" });
        return {
          success: true,
          message: `Proxy address balance is 0 ${tokenSymbol}. Solver was already paid and fee has already been cleared!`,
          order: updated || order,
          destination: treasuryAddress,
        };
      }

      const ethBalance = await publicClient.getBalance({ address: proxyAccount.address });
      const rawGasPrice = await publicClient
        .getGasPrice()
        .catch(() => (normChain === "bsc" ? BSC_FALLBACK_GAS_PRICE : 40_000_000_000n));
      const gasPrice = normChain === "bsc" && rawGasPrice < BSC_MIN_GAS_PRICE ? BSC_MIN_GAS_PRICE : rawGasPrice;
      const minNeededFloor =
        normChain === "polygon" ? parseUnits("0.006", 18) : normChain === "bsc" ? 0n : 30_000_000_000_000n;
      const gasNeeded = (gasPrice * 95_000n * 15n) / 10n;
      const targetGas = gasNeeded > minNeededFloor ? gasNeeded : minNeededFloor;

      if (ethBalance < targetGas) {
        try {
          const relayer = getRelayerWalletClientForChain(normChain);
          const advanceAmount = targetGas - ethBalance;
          const relayerTxOverrides = await getChainRelayerTxOverrides(normChain, publicClient);
          const fundTx = await relayer.sendTransaction({
            account: relayer.account,
            to: proxyAccount.address,
            value: advanceAmount,
            ...relayerTxOverrides,
          });
          await publicClient.waitForTransactionReceipt({ hash: fundTx, timeout: 35_000 });
          await new Promise((r) => setTimeout(r, 2500));
        } catch (fundErr) {
          console.warn("[Recover] Optional gas advance warning during fee sweep:", fundErr);
        }
      }

      const feeRes = await sendResilientErc20Transfer({
        chainKey: normChain,
        publicClient,
        walletClient,
        proxyAccount,
        tokenAddress,
        to: treasuryAddress,
        amount: liveFeeBal,
      });

      if (!feeRes.txHash) {
        return {
          success: false,
          message: `Failed to sweep remaining ${formatUnits(liveFeeBal, decimals)} ${tokenSymbol} fee to Treasury (${treasuryAddress}): ${feeRes.error}`,
          order,
        };
      }

      const feeTxHash = feeRes.txHash;
      const feeReceipt = await publicClient
        .waitForTransactionReceipt({ hash: feeTxHash as `0x${string}`, timeout: 45_000 })
        .catch(() => null);

      if (feeReceipt && feeReceipt.status === "reverted") {
        return {
          success: false,
          message: `Fee transfer transaction ${feeTxHash} reverted on-chain. Please retry.`,
          order,
        };
      }

      console.log(`[Recover] ✓ Remaining fee swept to ZkPay Treasury: ${feeTxHash}`);

      const updated = await updateProxySwapOrder(order.swapId, {
        status: "FORWARDED",
        feeTxHash,
      });

      return {
        success: true,
        message: `Solver was already paid! Successfully swept remaining ${formatUnits(liveFeeBal, decimals)} ${tokenSymbol} platform fee to ZkPay Treasury (${treasuryAddress})!`,
        txHash: feeTxHash,
        order: updated,
        recoveredAmount: `${formatUnits(liveFeeBal, decimals)} ${tokenSymbol}`,
        destination: treasuryAddress,
        explorerUrl: getExplorerTxUrl(order.chain, feeTxHash),
      };
    }

    // FEE SAFETY: when forwarding to the solver, a balance at or below the fee total is the platform
    // fee itself and must never be sent to the solver (it would be absorbed by the FLEX_INPUT quote).
    const isSolverDestination =
      cleanDestination.toLowerCase() === (order.solverDepositAddress || "").toLowerCase();
    if (action === "forward" && isSolverDestination && totalFeeUnits > 0n && tokenBalance <= totalFeeUnits) {
      return {
        success: false,
        message: `Refusing to forward ${formatUnits(tokenBalance, decimals)} ${tokenSymbol} to the solver: this is at or below the platform fee (${formatUnits(totalFeeUnits, decimals)} ${tokenSymbol}), so the swap principal has already left the proxy. To sweep it to Treasury, retry with customRecipient=${treasuryAddress}.`,
        order,
      };
    }

    let netSolverUnits = tokenBalance;
    let refundGasFeeUnits = 0n;
    if (action === "forward" && tokenBalance > totalFeeUnits) {
      netSolverUnits = tokenBalance - totalFeeUnits;
    } else if (
      action === "refund" &&
      options?.chargeRefundGasFee === true &&
      !options?.adminOverride &&
      !options?.amount
    ) {
      const liveRefundTokenPrice = await getLiveTokenPriceUsd(tokenSymbol).catch(() => 0);
      refundGasFeeUnits = computeTwoCentsAtomic(tokenSymbol, decimals, liveRefundTokenPrice);
      if (refundGasFeeUnits > 0n && tokenBalance <= refundGasFeeUnits) {
        const updated = await updateProxySwapOrder(order.swapId, {
          status: "EXPIRED",
          feeCredited: true,
          feeAmount: "0",
          zkpayFeeAmount: "0",
          partnerFeeAmount: "0",
          feeConfirmedOnChain: false,
          error: `Dust deposit (${formatUnits(tokenBalance, decimals)} ${tokenSymbol}) is <= ~$0.02 network refund gas fee.`,
        });
        return {
          success: true,
          message: `Sub-$0.02 dust deposit (${formatUnits(tokenBalance, decimals)} ${tokenSymbol}) skipped to protect relayer gas.`,
          order: updated || order,
        };
      }
      if (refundGasFeeUnits > 0n) {
        netSolverUnits = tokenBalance - refundGasFeeUnits;
      }
    } else if (options?.amount) {
      const parsed = parseUnits(options.amount, decimals);
      if (parsed <= 0n || parsed > tokenBalance) {
        return {
          success: false,
          message: `Invalid recovery amount '${options.amount}' (available: ${formatUnits(tokenBalance, decimals)} ${tokenSymbol}).`,
          order,
        };
      }
      netSolverUnits = parsed;
    }

    const sweepAmount = netSolverUnits;

    // Check if USDC supports gasless EIP-3009 transfer
    if (EIP3009_USDC[normChain] && tokenAddress.toLowerCase() === EIP3009_USDC[normChain].toLowerCase()) {
      try {
        console.log(`[Recover] Attempting gasless EIP-3009 USDC transfer on ${normChain}...`);
        let txHash = "";
        let gaslessTreasuryConfirmed = false;
        const bundledTreasuryUnits =
          action === "forward"
            ? totalFeeUnits
            : action === "refund"
            ? refundGasFeeUnits
            : 0n;

        if (bundledTreasuryUnits > 0n) {
          const outputs: GaslessTransferOutput[] = [
            { to: cleanDestination, value: netSolverUnits },
          ];
          const hasSeparateTreasury =
            treasuryAddress.toLowerCase() !== cleanDestination.toLowerCase();
          if (hasSeparateTreasury) {
            outputs.push({ to: treasuryAddress, value: bundledTreasuryUnits });
          }

          const bundleRes = await executeBundledGaslessUsdcTransfers({
            proxyAccount,
            tokenAddress,
            outputs,
            chainKey: normChain,
            publicClient,
          });
          txHash = bundleRes.txHash;
          gaslessTreasuryConfirmed = hasSeparateTreasury ? bundleRes.feeConfirmed : false;
          console.log(`[Recover] ✓ Atomic gasless Multicall3 bundled recipient + ZkPay Treasury in 1 tx: ${txHash}`);
        } else {
          txHash = await executeGaslessUsdcTransfer({
            proxyAccount,
            tokenAddress,
            to: cleanDestination,
            value: sweepAmount,
            chainKey: normChain,
            publicClient,
          });
        }

        const gaslessReceipt = await publicClient
          .waitForTransactionReceipt({ hash: txHash as `0x${string}`, timeout: 45_000 })
          .catch(() => null);

        if (!gaslessReceipt || gaslessReceipt.status !== "success") {
          throw new Error(
            gaslessReceipt
              ? `Gasless USDC transfer ${txHash} reverted on-chain (status: ${gaslessReceipt.status}).`
              : `Gasless USDC transfer ${txHash} confirmation timed out.`
          );
        }

        if (action === "forward") {
          notifyNearIntentsDepositSubmit(cleanDestination, txHash).catch(() => {});
        }

        const updated = await updateProxySwapOrder(order.swapId, {
          status: action === "refund" ? "REFUNDED" : action === "custom" ? "RECOVERED" : "FORWARDED",
          ...(action === "refund"
            ? {
                refundTxHash: txHash,
                feeCredited: true,
                feeAmount: "0",
                zkpayFeeAmount: "0",
                partnerFeeAmount: "0",
                feeConfirmedOnChain: false,
                error: `Refunded to ${cleanDestination}`,
              }
            : action === "custom"
            ? {
                forwardTxHash: txHash,
                feeCredited: true,
                feeAmount: "0",
                zkpayFeeAmount: "0",
                partnerFeeAmount: "0",
                feeConfirmedOnChain: false,
              }
            : {
                forwardTxHash: txHash,
                forwardBroadcastAt: Date.now(),
                feeTxHash: gaslessTreasuryConfirmed ? txHash : undefined,
                feeConfirmedOnChain: gaslessTreasuryConfirmed,
                totalAmountIn: tokenBalance.toString(),
                netSwapAmount: netSolverUnits.toString(),
                feeAmount: (gaslessTreasuryConfirmed ? totalFeeUnits : 0n).toString(),
                fixedFeeAmount: (gaslessTreasuryConfirmed ? fixedFeeUnits : 0n).toString(),
                zkpayFeeAmount: gaslessTreasuryConfirmed ? zkpayFeeUnits.toString() : "0",
                partnerFeeAmount: gaslessTreasuryConfirmed ? partnerFeeUnits.toString() : "0",
              }),
        });

        const explorerUrl = getExplorerTxUrl(order.chain, txHash);
        return {
          success: true,
          message: `Successfully forwarded ${formatUnits(netSolverUnits, decimals)} ${tokenSymbol} to ${cleanDestination}${totalFeeUnits > 0n ? ` (+ fee ${formatUnits(totalFeeUnits, decimals)} to ZkPay Treasury in 1 tx)` : ""}!`,
          txHash,
          order: updated,
          recoveredAmount: `${formatUnits(netSolverUnits, decimals)} ${tokenSymbol}`,
          destination: cleanDestination,
          explorerUrl,
        };
      } catch (gaslessErr: any) {
        console.warn(`[Recover] Gasless transfer failed, falling back to standard transfer:`, gaslessErr?.message || gaslessErr);
      }
    }

    const ethBalance = await publicClient.getBalance({ address: proxyAccount.address });
    const feeData = await publicClient.estimateFeesPerGas().catch(() => null);
    const gasPrice = await publicClient.getGasPrice();
    const rawMaxFee = feeData?.maxFeePerGas && feeData.maxFeePerGas > gasPrice ? feeData.maxFeePerGas : (gasPrice * 13n) / 10n;
    const minChainGasPrice = normChain === "polygon" ? 40_000_000_000n : normChain === "bsc" ? BSC_MIN_GAS_PRICE : 0n;
    const maxFee = rawMaxFee > minChainGasPrice ? rawMaxFee : minChainGasPrice;
    const transfersCount =
      (action === "forward" && totalFeeUnits > 0n) ||
      (action === "refund" && refundGasFeeUnits > 0n)
        ? 2n
        : 1n;
    const calculatedGas = (maxFee * 95000n * transfersCount * 15n) / 10n;
    const minNeededFloor = normChain === "polygon" 
      ? parseUnits("0.01", 18) 
      : (normChain === "bsc" ? 0n /* Dynamic: no fixed BNB floor */ : 35_000_000_000_000n);
    const gasNeeded = calculatedGas > minNeededFloor ? calculatedGas : minNeededFloor;

    if (ethBalance < gasNeeded) {
      try {
        const relayer = getRelayerWalletClientForChain(normChain);
        const relayerBal = await publicClient.getBalance({ address: relayer.account.address });
        const advanceAmount = gasNeeded - ethBalance;
        assertSafeRelayerGasAdvance(normChain, maxFee, advanceAmount);

        if (relayerBal > advanceAmount * 2n) {
          const relayerTxOverrides = await getChainRelayerTxOverrides(normChain, publicClient);
          const fundTx = await relayer.sendTransaction({
            account: relayer.account,
            to: proxyAccount.address,
            value: advanceAmount,
            ...relayerTxOverrides,
          });
          await publicClient.waitForTransactionReceipt({ hash: fundTx, timeout: 35_000 });
          console.log(`[Recover] ✓ Gas advance to proxy ${proxyAccount.address} on ${normChain}: ${fundTx}`);
          // 2.5s propagation sleep to ensure Bor RPC nodes have updated proxy balance
          await new Promise((r) => setTimeout(r, 2500));
        } else {
          const nativeSym = normChain === "polygon" ? "POL" : normChain === "bsc" ? "BNB" : "ETH";
          return {
            success: false,
            message: `Proxy wallet holds ${formatUnits(sweepAmount, decimals)} ${tokenSymbol}, but has insufficient native ${nativeSym} for network gas fee (${ethBalance} wei) and relayer gas tank is low (${formatUnits(relayerBal, 18)} ${nativeSym}). Please send some ${nativeSym} to relayer address ${relayer.account.address} or proxy address ${proxyAccount.address}.`,
            order,
          };
        }
      } catch (advanceErr: any) {
        console.warn(`[Recover] Relayer gas advance failed on ${normChain}:`, advanceErr);
        const nativeSym = normChain === "polygon" ? "POL" : normChain === "bsc" ? "BNB" : "ETH";
        return {
          success: false,
          message: `Proxy wallet holds ${formatUnits(sweepAmount, decimals)} ${tokenSymbol}, but has insufficient native ${nativeSym} for gas fee (${ethBalance} wei). Please send ~0.05 ${nativeSym} to proxy address ${proxyAccount.address} to power the transaction, then retry.`,
          order,
        };
      }
    }

    // 1. Transfer Net to Solver FIRST (Crucial: Prevents Near Intents solver deadline expiry!)
    // Re-verify real-time on-chain token balance before sending transfer!
    // (A background daemon or previous run may have already swept the balance during gas advance)
    const liveTokenBal = (await publicClient.readContract({
      address: tokenAddress,
      abi: ERC20_ABI,
      functionName: "balanceOf",
      args: [proxyAccount.address],
    })) as bigint;

    if (liveTokenBal === 0n) {
      console.log(`[Recover] Proxy ${proxyAccount.address} balance is 0 ${tokenSymbol}. Funds already swept.`);
      const updated = await updateProxySwapOrder(order.swapId, {
        status: action === "refund" ? "REFUNDED" : action === "custom" ? "RECOVERED" : "FORWARDED",
        ...(action === "refund" || action === "custom"
          ? { feeCredited: true, feeAmount: "0", zkpayFeeAmount: "0", partnerFeeAmount: "0", feeConfirmedOnChain: false }
          : {}),
      });
      return {
        success: true,
        message: `Proxy address balance is 0 ${tokenSymbol}. Funds have already been successfully swept / forwarded on-chain!`,
        order: updated || order,
      };
    }

    // Check if recipient or sender is blacklisted by USDT compliance contract
    const isRecipientBlocked = await publicClient.readContract({
      address: tokenAddress,
      abi: parseAbi(["function isBlocked(address) view returns (bool)"]),
      functionName: "isBlocked",
      args: [cleanDestination],
    }).catch(() => false);

    if (isRecipientBlocked) {
      return {
        success: false,
        message: `Recipient address ${cleanDestination} is blacklisted by the Tether (USDT) contract compliance! Tokens cannot be sent to this destination. Please select "Refund to User" (${order.refundTo}) or enter a custom recipient address to safely recover the funds.`,
        order,
      };
    }

    const isSenderBlocked = await publicClient.readContract({
      address: tokenAddress,
      abi: parseAbi(["function isBlocked(address) view returns (bool)"]),
      functionName: "isBlocked",
      args: [proxyAccount.address],
    }).catch(() => false);

    if (isSenderBlocked) {
      return {
        success: false,
        message: `Proxy address ${proxyAccount.address} has been flagged/blocked by the ${tokenSymbol} contract compliance.`,
        order,
      };
    }

    const finalSolverUnits =
      action === "forward" && isSolverDestination && totalFeeUnits > 0n
        ? getSafeSolverForwardAmount(liveTokenBal, totalFeeUnits, netSolverUnits)
        : liveTokenBal >= netSolverUnits
        ? netSolverUnits
        : liveTokenBal;
    if (finalSolverUnits === 0n) {
      return {
        success: false,
        message: `Live proxy balance (${formatUnits(liveTokenBal, decimals)} ${tokenSymbol}) dropped below the expected net amount; the principal has already left the proxy. Not forwarding the remaining fee to the solver.`,
        order,
      };
    }
    console.log(`[Recover] Executing ERC-20 transfer of ${formatUnits(finalSolverUnits, decimals)} ${tokenSymbol} to ${cleanDestination}...`);

    const transferRes = await sendResilientErc20Transfer({
      chainKey: normChain,
      publicClient,
      walletClient,
      proxyAccount,
      tokenAddress,
      to: cleanDestination,
      amount: finalSolverUnits,
    });

    const txHash = transferRes.txHash;

    if (!txHash) {
      console.error(`[Recover] Transfer failed on-chain:`, transferRes.error);
      const postBal = (await publicClient.readContract({
        address: tokenAddress,
        abi: ERC20_ABI,
        functionName: "balanceOf",
        args: [proxyAccount.address],
      }).catch(() => 0n)) as bigint;

      if (postBal === 0n) {
        const updated = await updateProxySwapOrder(order.swapId, {
          status: action === "refund" ? "EXPIRED" : "FORWARDED",
          ...(action === "refund"
            ? { feeCredited: true, feeAmount: "0", zkpayFeeAmount: "0", partnerFeeAmount: "0" }
            : {}),
        });
        return {
          success: true,
          message: `Proxy ${tokenSymbol} balance is 0. The transfer was successfully executed by a concurrent process.`,
          order: updated || order,
        };
      }

      const postEth = await publicClient.getBalance({ address: proxyAccount.address }).catch(() => 0n);
      const detailedError = transferRes.error || "RPC broadcast failed";
      const nativeSym = normChain === "polygon" ? "POL" : normChain === "bsc" ? "BNB" : "ETH";

      return {
        success: false,
        message: `On-chain transfer to ${cleanDestination} failed: ${detailedError}. Proxy holds ${formatUnits(postBal, decimals)} ${tokenSymbol} and ${formatUnits(postEth, 18)} ${nativeSym}. Please retry in a few seconds or check RPC connectivity.`,
        order,
      };
    }

    // CRITICAL: Wait for solver/recipient transfer receipt and verify it succeeded on-chain BEFORE saving forwardTxHash or sending fee!
    const solverReceipt = await publicClient
      .waitForTransactionReceipt({ hash: txHash as `0x${string}`, timeout: 45_000 })
      .catch(() => null);

    if (solverReceipt && solverReceipt.status === "reverted") {
      console.error(`[Recover] ✗ Transfer to ${cleanDestination} REVERTED on-chain: ${txHash}`);
      await updateProxySwapOrder(order.swapId, {
        status: "PENDING_DEPOSIT",
        forwardTxHash: undefined,
        error: `Transfer transaction ${txHash} reverted on-chain.`,
      }).catch(() => {});
      return {
        success: false,
        message: `On-chain transfer to ${cleanDestination} reverted on-chain (tx: ${txHash}). Funds are still safely in the proxy wallet; please retry.`,
        txHash,
        order,
        explorerUrl: getExplorerTxUrl(order.chain, txHash),
      };
    }

    if (!solverReceipt || solverReceipt.status !== "success") {
      const postBalCheck = (await publicClient
        .readContract({
          address: tokenAddress,
          abi: ERC20_ABI,
          functionName: "balanceOf",
          args: [proxyAccount.address],
        })
        .catch(() => liveTokenBal)) as bigint;
      if (postBalCheck >= liveTokenBal) {
        return {
          success: false,
          message: `Transfer ${txHash} confirmation timed out and balance is still in proxy. Check explorer before retrying.`,
          txHash,
          order,
          explorerUrl: getExplorerTxUrl(order.chain, txHash),
        };
      }
    }

    // Confirmed on-chain: checkpoint status & txHash (feeConfirmedOnChain stays false until fee tx confirms)
    await updateProxySwapOrder(order.swapId, {
      status: action === "refund" ? "REFUNDED" : action === "custom" ? "RECOVERED" : "FORWARDED",
      ...(action === "refund"
        ? {
            refundTxHash: txHash,
            feeCredited: true,
            feeAmount: "0",
            zkpayFeeAmount: "0",
            partnerFeeAmount: "0",
            feeConfirmedOnChain: false,
            error: `Refunded to ${cleanDestination}`,
          }
        : action === "custom"
        ? {
            forwardTxHash: txHash,
            feeCredited: true,
            feeAmount: "0",
            zkpayFeeAmount: "0",
            partnerFeeAmount: "0",
            feeConfirmedOnChain: false,
          }
        : {
            forwardTxHash: txHash,
            feeConfirmedOnChain: false,
          }),
    }).catch(() => {});

    if (action === "forward") {
      notifyNearIntentsDepositSubmit(cleanDestination, txHash).catch(() => {});
    }

    console.log(`[Recover] ✓ Transfer to ${cleanDestination} confirmed on-chain: ${txHash}`);

    // 2. Transfer fees (or user-fault refund gas recovery) to Treasury
    let feeTxHash = "";
    const targetTreasuryUnits =
      action === "forward"
        ? totalFeeUnits
        : action === "refund"
        ? refundGasFeeUnits
        : 0n;
    if (targetTreasuryUnits > 0n && treasuryAddress.toLowerCase() !== cleanDestination.toLowerCase()) {
      try {
        const remainingBal = (await publicClient.readContract({
          address: tokenAddress,
          abi: ERC20_ABI,
          functionName: "balanceOf",
          args: [proxyAccount.address],
        })) as bigint;
        const feeToSend = remainingBal >= targetTreasuryUnits ? targetTreasuryUnits : remainingBal;
        if (feeToSend > 0n) {
          const feeRes = await sendResilientErc20Transfer({
            chainKey: normChain,
            publicClient,
            walletClient,
            proxyAccount,
            tokenAddress,
            to: treasuryAddress,
            amount: feeToSend,
          });
          if (feeRes.txHash) {
            console.log(`[Recover] Token ZkPay Treasury fee transfer broadcast: ${feeRes.txHash}`);
            const feeReceipt = await publicClient
              .waitForTransactionReceipt({ hash: feeRes.txHash as `0x${string}` })
              .catch(() => null);
            if (feeReceipt && feeReceipt.status === "success") {
              feeTxHash = feeRes.txHash;
              console.log(`[Recover] ✓ Token ZkPay Treasury fee confirmed on-chain: ${feeTxHash}`);
            } else {
              console.warn(`[Recover] ✗ Token ZkPay Treasury fee transfer unconfirmed/reverted: ${feeRes.txHash}`);
            }
          }
        }
      } catch (feeErr) {
        console.error("[Recover] Token ZkPay Treasury fee transfer error:", feeErr);
      }
    }

    // 3. Sweep leftover native gas dust back to relayer (exact 21,000 gas legacy transfer leaving 0 dust)
    await sweepProxyNativeDustToRelayer(normChain, publicClient, walletClient, proxyAccount);

    const updated = await updateProxySwapOrder(order.swapId, {
      status: action === "refund" ? "REFUNDED" : action === "custom" ? "RECOVERED" : "FORWARDED",
      ...(action === "refund"
        ? {
            refundTxHash: txHash,
            feeCredited: true,
            feeAmount: "0",
            zkpayFeeAmount: "0",
            partnerFeeAmount: "0",
            feeConfirmedOnChain: false,
            error: `Refunded to ${cleanDestination}`,
          }
        : action === "custom"
        ? {
            forwardTxHash: txHash,
            feeCredited: true,
            feeAmount: "0",
            zkpayFeeAmount: "0",
            partnerFeeAmount: "0",
            feeConfirmedOnChain: false,
          }
        : {
            forwardTxHash: txHash,
            forwardBroadcastAt: Date.now(),
            treasuryAddress,
            feeDestination: liveEvmRecFeeDest?.mode || "TREASURY",
            feeTxHash: feeTxHash || undefined,
            feeConfirmedOnChain: Boolean(feeTxHash),
            totalAmountIn: liveTokenBal.toString(),
            netSwapAmount: finalSolverUnits.toString(),
            feeAmount: (feeTxHash ? totalFeeUnits : 0n).toString(),
            fixedFeeAmount: (feeTxHash ? fixedFeeUnits : 0n).toString(),
            zkpayFeeAmount: (feeTxHash ? zkpayFeeUnits : 0n).toString(),
            partnerFeeAmount: (feeTxHash ? partnerFeeUnits : 0n).toString(),
          }),
    });

    if (action === "forward" && liveEvmRecFeeDest && feeTxHash) {
      await recordSolverFeeInPool({
        poolAssetKey: liveEvmRecFeeDest.poolAssetKey,
        mode: liveEvmRecFeeDest.mode,
        toAddress: treasuryAddress,
        amountAtomic: totalFeeUnits,
        txHash: feeTxHash,
        swapId: order.swapId,
        fromAddress: order.proxyDepositAddress,
      });
    }

    const explorerUrl = getExplorerTxUrl(order.chain, txHash);

    return {
      success: true,
      message: `Successfully forwarded ${formatUnits(netSolverUnits, decimals)} ${tokenSymbol} to ${cleanDestination}${totalFeeUnits > 0n ? ` (+ fee ${formatUnits(totalFeeUnits, decimals)} to ZkPay Treasury)` : ""}!`,
      txHash,
      order: updated,
      recoveredAmount: `${formatUnits(netSolverUnits, decimals)} ${tokenSymbol}`,
      destination: cleanDestination,
      explorerUrl,
    };
  }
} finally {
  sweepLocks.delete(lockKey);
}
}

let sweeperTimeout: ReturnType<typeof setTimeout> | null = null;
let sweeperIsIdleMode = false;
let isSweeperTickActive = false;
let sweeperTickStartedAt = 0;
const SWEEPER_WATCHDOG_MS = 5 * 60_000;
const SWEEPER_ACTIVE_INTERVAL_MS = Math.max(
  10_000,
  Number(process.env.SWEEPER_INTERVAL_MS) || 15_000
);
const SWEEPER_IDLE_INTERVAL_MS = Math.max(
  SWEEPER_ACTIVE_INTERVAL_MS,
  Number(process.env.SWEEPER_IDLE_INTERVAL_MS) || 120_000
);
const EXPIRED_RECHECK_COOLDOWN_MS = 120_000;
const STUCK_REFUND_COOLDOWN_MS = 300_000;
const OLD_FORWARDED_POLL_COOLDOWN_MS = 120_000;
const tickCooldowns = new Map<string, number>();

function canCheckWithCooldown(key: string, cooldownMs: number): boolean {
  const now = Date.now();
  const prev = tickCooldowns.get(key);
  if (prev && now - prev < cooldownMs) return false;
  tickCooldowns.set(key, now);
  if (tickCooldowns.size > 2000) {
    const oldestKey = tickCooldowns.keys().next().value;
    if (oldestKey) tickCooldowns.delete(oldestKey);
  }
  return true;
}

/**
 * Starts the automatic background sweeper daemon.
 * Periodically scans all PENDING_DEPOSIT proxy orders:
 * 1. If an order has received funds, it forwards to solver immediately.
 * 2. If an order has expired (past deadline) with funds deposited, it automatically refunds 100% to the user's refundTo address!
 * 3. If an order has 0 balance and expired > 1 hour ago, marks status as EXPIRED.
 * 4. Checks FORWARDED orders against NEAR Intents solver status and automatically credits partner fees upon SETTLED status!
 */
/**
 * Checks whether a proxy account currently holds deposited funds.
 * Returns `null` if the RPC check itself failed (so callers never confuse an RPC error with an empty wallet).
 */
async function checkProxyDepositFundsTriState(order: ProxySwapOrder): Promise<boolean | null> {
  const normChain = normalizeChain(order.chain) || order.chain.toLowerCase();
  try {
    if (normChain === "sol") {
      const balanceRes = await fetchSolanaRpc("getBalance", [order.proxyDepositAddress]);
      if (balanceRes?.value === undefined) return null;
      const lamports = BigInt(balanceRes.value || 0);
      return lamports > 5000n;
    } else if (normChain === "ltc") {
      const { getLtcBalanceAndUtxos } = await import("./ltcClient");
      const { balanceSatoshis } = await getLtcBalanceAndUtxos(order.proxyDepositAddress);
      return balanceSatoshis > 3000n;
    } else {
      const publicClient = getPublicClientForChain(order.chain);
      if (!isAddress(order.proxyDepositAddress)) return false;
      const cleanAddress = getAddress(order.proxyDepositAddress as `0x${string}`);
      const upperSymbol = normalizeOrderFromAsset(order);
      const isNative =
        upperSymbol === "ETH" ||
        upperSymbol === "BNB" ||
        upperSymbol === "POL" ||
        upperSymbol === "MATIC";

      if (isNative) {
        const nativeBal = await publicClient.getBalance({ address: cleanAddress });
        const expectedAtomic = parseExpectedAtomic(order.totalAmountIn, 18);
        const minNativeFloor = 500_000_000_000_000n; // 0.0005 native gas token floor
        const tenPercent = expectedAtomic > 0n ? expectedAtomic / 10n : minNativeFloor;
        const threshold = minNativeFloor < tenPercent ? minNativeFloor : tenPercent;
        return nativeBal > 0n && nativeBal >= threshold;
      }

      // ERC-20 orders: ONLY inspect the ERC-20 balance (never treat leftover relayer gas dust as deposit funds!)
      const tokenMap = CHAIN_TOKENS[normChain] || {};
      let tokenAddress: `0x${string}` | null = tokenMap[upperSymbol] || null;
      if (!tokenAddress && order.originAssetId?.includes("0x")) {
        const match = order.originAssetId.match(/0x[a-fA-F0-9]{40}/);
        if (match) tokenAddress = getAddress(match[0] as `0x${string}`);
      }
      if (tokenAddress) {
        const [tokenBal, tokenDecimals] = await Promise.all([
          publicClient.readContract({
            address: tokenAddress,
            abi: ERC20_ABI,
            functionName: "balanceOf",
            args: [cleanAddress],
          }) as Promise<bigint>,
          publicClient.readContract({
            address: tokenAddress,
            abi: ERC20_ABI,
            functionName: "decimals",
          }).catch(() => 6) as Promise<number>,
        ]);
        // Require economically viable balance (>= $0.25 or >= 10% of expected order) before sponsoring gas for expired auto-refund
        const quarterDollar = tokenDecimals >= 2 ? 25n * 10n ** BigInt(tokenDecimals - 2) : 1n;
        const expectedAtomic = parseExpectedAtomic(order.totalAmountIn, Number(tokenDecimals));
        const tenPercent = expectedAtomic > 0n ? expectedAtomic / 10n : quarterDollar;
        const minRefundFloor = quarterDollar < tenPercent ? quarterDollar : tenPercent;
        if (tokenBal > 0n && tokenBal >= minRefundFloor) return true;
      }
      return false;
    }
  } catch (e) {
    console.warn(`[ProxySweeperDaemon] Error checking balance for order ${order.swapId}:`, e);
    return null;
  }
}

async function hasProxyDepositFunds(order: ProxySwapOrder): Promise<boolean> {
  return (await checkProxyDepositFundsTriState(order)) === true;
}

const recentForwardReconcileAt = new Map<string, number>();

const SAFE_EXPLORER_HOSTS = new Set([
  "basescan.org",
  "etherscan.io",
  "arbiscan.io",
  "polygonscan.com",
  "bscscan.com",
  "solscan.io",
  "explorer.solana.com",
  "solana.fm",
  "litecoinspace.org",
  "blockchair.com",
  "chain.so",
  "sochain.com",
  "tronscan.org",
  "mempool.space",
]);

function sanitizeSolverExplorerUrl(rawUrl: unknown): string | undefined {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return undefined;
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== "https:") return undefined;
    const host = u.hostname.toLowerCase();
    for (const allowed of SAFE_EXPLORER_HOSTS) {
      if (host === allowed || host.endsWith(`.${allowed}`)) return u.toString();
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Single source of truth for reconciling a FORWARDED order against the external Solver:
 * - Only marks SETTLED (and credits partner fee) when the Solver explicitly reports SUCCESS / SETTLED.
 * - Marks REFUNDED / FAILED when the Solver reports REFUNDED / FAILED / INCOMPLETE_DEPOSIT.
 * - On transient HTTP_ERROR (429/5xx/timeout): leaves order untouched so next tick retries cleanly.
 * - On PROCESSING / KNOWN_DEPOSIT_TX: never resets/refunds; escalates to NEEDS_MANUAL_REVIEW only after 6h.
 * - On PENDING_DEPOSIT: re-submits `forwardTxHash`, checks on-chain state, and only recovers if tx truly dropped.
 */
export async function reconcileForwardedSolverOrder(
  order: ProxySwapOrder,
  partnerUserIdHint?: string
): Promise<ProxySwapOrder> {
  if (order.fulfillmentMode === "INTERNAL_POOL" || !order.solverDepositAddress) return order;

  // Deduplicate concurrent/back-to-back checks within 8s so admin page load doesn't trigger 1Click 429 rate limits
  const lastCheck = recentForwardReconcileAt.get(order.swapId) || 0;
  if (Date.now() - lastCheck < 8_000) {
    return (await getProxyOrderBySwapId(order.swapId)) || order;
  }
  recentForwardReconcileAt.set(order.swapId, Date.now());
  if (recentForwardReconcileAt.size > 2000) {
    const oldestKey = recentForwardReconcileAt.keys().next().value;
    if (oldestKey) recentForwardReconcileAt.delete(oldestKey);
  }

  const solverUrl = `https://1click.chaindefuser.com/v0/status?depositAddress=${encodeURIComponent(order.solverDepositAddress.trim())}`;
  const res = await fetch(solverUrl, {
    headers: buildOneClickHeaders(),
    signal: AbortSignal.timeout(5000),
  }).catch(() => null);

  let data: any = null;
  let rawSt = "HTTP_ERROR";
  if (res && res.ok) {
    data = await res.json().catch(() => null);
    rawSt = String(data?.status || "").toUpperCase() || "HTTP_ERROR";
  } else {
    recentForwardReconcileAt.delete(order.swapId);
    // Transient Solver API error (429/5xx/network timeout): retry on next tick, never freeze or reset order
    return order;
  }

  // Only re-submit forwardTxHash when Solver still says PENDING_DEPOSIT (KNOWN_DEPOSIT_TX already has the tx hash)
  if (rawSt === "PENDING_DEPOSIT" && order.forwardTxHash) {
    const submitted = await notifyNearIntentsDepositSubmit(
      order.solverDepositAddress,
      order.forwardTxHash
    ).catch(() => false);
    if (submitted) {
      const reRes = await fetch(solverUrl, {
        headers: buildOneClickHeaders(),
        signal: AbortSignal.timeout(5000),
      }).catch(() => null);
      if (reRes && reRes.ok) {
        data = await reRes.json().catch(() => data);
        rawSt = String(data?.status || "").toUpperCase() || rawSt;
      }
    }
  }

  if (rawSt === "SUCCESS" || rawSt === "SETTLED") {
    const swapDetails = data?.swapDetails || {};
    const rawOriginHash = swapDetails?.originChainTxHashes?.[0]?.hash;
    const rawDestHash = swapDetails?.destinationChainTxHashes?.[0]?.hash;
    const safeDestHash =
      typeof rawDestHash === "string" && /^[a-zA-Z0-9x_-]{8,128}$/.test(rawDestHash)
        ? rawDestHash
        : undefined;
    const safeDestExplorer = sanitizeSolverExplorerUrl(
      swapDetails?.destinationChainTxHashes?.[0]?.explorerUrl
    );
    const settledAmountFormatted =
      typeof swapDetails?.amountOutFormatted === "string" && swapDetails.amountOutFormatted.trim()
        ? swapDetails.amountOutFormatted.trim()
        : undefined;
    const needsFeeRecredit = Boolean(
      order.feeCredited && (!order.partnerFeeUsd || order.partnerFeeUsd === 0)
    );
    const updatedOrder =
      (await updateProxySwapOrder(order.swapId, {
        status: "SETTLED",
        ...(needsFeeRecredit ? { feeCredited: false } : {}),
        ...(partnerUserIdHint && !order.partnerUserId ? { partnerUserId: partnerUserIdHint } : {}),
        ...(rawOriginHash && !order.forwardTxHash ? { forwardTxHash: rawOriginHash } : {}),
        ...(safeDestHash ? { destinationTxHash: safeDestHash } : {}),
        ...(safeDestExplorer ? { destinationExplorerUrl: safeDestExplorer } : {}),
        ...(settledAmountFormatted ? { settledAmountFormatted } : {}),
        error: undefined,
      })) || {
        ...order,
        status: "SETTLED" as const,
        ...(needsFeeRecredit ? { feeCredited: false } : {}),
        ...(partnerUserIdHint && !order.partnerUserId ? { partnerUserId: partnerUserIdHint } : {}),
        ...(safeDestHash ? { destinationTxHash: safeDestHash } : {}),
        ...(safeDestExplorer ? { destinationExplorerUrl: safeDestExplorer } : {}),
        ...(settledAmountFormatted ? { settledAmountFormatted } : {}),
      };
    await creditPartnerFeeOnSettlement(updatedOrder).catch(() => {});
    if (updatedOrder.paylinkId) {
      import("./paylinkStore")
        .then((m) =>
          m.markPaylinkPaidIfSingleUse(updatedOrder.paylinkId!, {
            swapId: updatedOrder.swapId,
            txHash: safeDestHash || updatedOrder.forwardTxHash || rawOriginHash,
            explorerUrl: safeDestExplorer || getExplorerTxUrl(updatedOrder.destinationChain, safeDestHash || updatedOrder.forwardTxHash || ""),
            fromAsset: updatedOrder.fromAsset,
            fromChain: updatedOrder.chain,
            amountIn: updatedOrder.totalAmountFormatted,
            amountOut: settledAmountFormatted || updatedOrder.expectedAmountOutFormatted,
            mode: "SWAP",
          })
        )
        .catch(() => {});
    }
    notifyProxySwapSettledToDiscord(updatedOrder).catch(() => {});
    return updatedOrder;
  }

  if (rawSt === "REFUNDED") {
    const refunded = (await updateProxySwapOrder(order.swapId, { status: "REFUNDED" })) || {
      ...order,
      status: "REFUNDED" as const,
    };
    if (order.paylinkId) {
      import("./paylinkStore")
        .then((m) => m.unlockPaylinkIfFailed(order.paylinkId!, order.swapId))
        .catch(() => {});
    }
    return refunded;
  }

  if (rawSt === "FAILED" || rawSt === "INCOMPLETE_DEPOSIT") {
    const failed =
      (await updateProxySwapOrder(order.swapId, {
        status: "FAILED",
        error: `Solver reported ${rawSt}`,
      })) || { ...order, status: "FAILED" as const };
    if (order.paylinkId) {
      import("./paylinkStore")
        .then((m) => m.unlockPaylinkIfFailed(order.paylinkId!, order.swapId))
        .catch(() => {});
    }
    return failed;
  }

  const ageMs = Date.now() - (Number(order.forwardBroadcastAt || order.createdAt) || 0);

  // Solver already acknowledged the deposit (KNOWN_DEPOSIT_TX / PROCESSING): never reset or refund!
  if (rawSt === "KNOWN_DEPOSIT_TX" || rawSt === "PROCESSING") {
    if (ageMs >= 6 * 60 * 60_000) {
      return (
        (await updateProxySwapOrder(order.swapId, {
          status: "NEEDS_MANUAL_REVIEW",
          error: `Solver remained in ${rawSt} for >6h without final settlement.`,
        })) || { ...order, status: "NEEDS_MANUAL_REVIEW" }
      );
    }
    return order;
  }

  // Only inspect proxy balance for dropped-tx recovery when Solver explicitly still reports PENDING_DEPOSIT
  if (rawSt === "PENDING_DEPOSIT" && ageMs >= 120_000) {
    // If EVM forwardTxHash is already confirmed successful on-chain, never reset/refund it as dropped
    let forwardConfirmedOnChain = false;
    if (order.forwardTxHash && order.forwardTxHash.startsWith("0x")) {
      try {
        const rcpt = await getPublicClientForChain(order.chain)
          .getTransactionReceipt({ hash: order.forwardTxHash as `0x${string}` })
          .catch(() => null);
        if (rcpt?.status === "success") {
          forwardConfirmedOnChain = true;
        }
      } catch {
        // ignore RPC errors; tri-state check below handles safely
      }
    }

    const stillInProxy = forwardConfirmedOnChain ? false : await checkProxyDepositFundsTriState(order);
    const effectiveExpiresAt =
      Number(order.expiresAt) || Number(order.createdAt) + 15 * 60_000;

    if (stillInProxy === true) {
      if (Date.now() > effectiveExpiresAt) {
        const refundRes = await recoverProxyDeposit(order.proxyDepositAddress, {
          action: "refund",
          allowFromForwarded: true,
        });
        if (refundRes.success) {
          return (
            (await updateProxySwapOrder(order.swapId, {
              status: "REFUNDED",
              refundTxHash: refundRes.txHash,
              error: `Dropped forward transaction recovered; automatically refunded 100% to ${order.refundTo}.`,
            })) || { ...order, status: "REFUNDED" }
          );
        }
        return (
          (await updateProxySwapOrder(order.swapId, {
            status: "REFUND_PENDING",
            error: refundRes.message || "Forward tx dropped; queued for automatic refund.",
          })) || { ...order, status: "REFUND_PENDING" }
        );
      } else {
        const reset =
          (await updateProxySwapOrder(order.swapId, {
            status: "PENDING_DEPOSIT",
            forwardTxHash: undefined,
            forwardBroadcastAt: undefined,
          })) || { ...order, status: "PENDING_DEPOSIT" as const, forwardTxHash: undefined, forwardBroadcastAt: undefined };
        return checkAndForwardProxyDeposit(reset);
      }
    }

    // Proxy wallet is explicitly confirmed empty on-chain (stillInProxy === false, NOT null from an RPC error!)
    if (stillInProxy === false) {
      // NEVER fabricate SETTLED or credit partner fees without explicit solver confirmation.
      if (order.forwardTxHash && ageMs >= 4 * 60 * 60_000) {
        return (
          (await updateProxySwapOrder(order.swapId, {
            status: "NEEDS_MANUAL_REVIEW",
            error: "Forwarded on-chain, but solver did not confirm settlement within 4h.",
          })) || { ...order, status: "NEEDS_MANUAL_REVIEW" }
        );
      }

      if (!order.forwardTxHash && Date.now() > effectiveExpiresAt) {
        return (
          (await updateProxySwapOrder(order.swapId, {
            status: "EXPIRED",
            error: "Order expired with empty proxy wallet and no forward transaction.",
          })) || { ...order, status: "EXPIRED" }
        );
      }
    }
  }

  return order;
}

/**
 * Executes a single sweep and settlement cycle across all active proxy swap orders.
 * Returns the count of checked orders and processed operations.
 */
export async function runProxySweeperTick(): Promise<{ checked: number; processed: number }> {
  if (isSweeperTickActive) {
    if (Date.now() - sweeperTickStartedAt < SWEEPER_WATCHDOG_MS) {
      return { checked: 0, processed: 0 };
    }
    console.warn("[ProxySweeperDaemon] Watchdog resetting hung sweeper tick after 5 minutes.");
  }
  isSweeperTickActive = true;
  sweeperTickStartedAt = Date.now();
  let checked = 0;
  let processed = 0;

  try {
    // Phase 1: Sweep PENDING_DEPOSIT / FORWARDING orders in parallel batches of 4 with a 42s serverless time budget
    // so active swaps never queue behind slow RPC calls or die at Vercel's 60s maxDuration.
    const SWEEPER_TICK_BUDGET_MS = 42_000;
    const SWEEPER_BATCH_CONCURRENCY = 4;
    const pendingOrders = await getPendingProxyOrders();
    if (pendingOrders && pendingOrders.length > 0) {
      const processOnePendingOrder = async (order: ProxySwapOrder) => {
        try {
          if (
            order.status === "PAYING_OUT" ||
            (order.fulfillmentMode === "INTERNAL_POOL" &&
              Boolean(order.destinationTxHash) &&
              !order.refundTxHash)
          ) {
            if (order.destinationTxHash) {
              // Payout was already broadcast on-chain; reconcile/heal via processInternalLiquidityOrder
              const { processInternalLiquidityOrder } = await import("./liquidityEngine");
              const res = await processInternalLiquidityOrder(order);
              if (res.status === "SETTLED" || res.status === "REFUNDED") processed++;
              return;
            }
            // Never auto-refund a PAYING_OUT order without destinationTxHash — escalate to manual review to block double-pay
            const startedAt = order.payoutStartedAt || order.lastAttemptAt || order.createdAt;
            if (Date.now() - startedAt > 180_000) {
              await updateProxySwapOrder(order.swapId, {
                status: "NEEDS_MANUAL_REVIEW",
                error:
                  "Liquidity payout worker timed out before recording tx hash; frozen for manual verification.",
              });
            }
            return;
          }

          if (order.status === "REFUNDING") {
            const startedAt = order.lastAttemptAt || order.createdAt;
            if (Date.now() - startedAt > 180_000) {
              await updateProxySwapOrder(order.swapId, {
                status: "REFUND_PENDING",
                error: "Refund worker timed out; re-queued for automatic refund.",
              });
            }
            return;
          }

          const effectiveOrderExpiry =
            order.status === "DETECTED" &&
            order.detectedAt &&
            order.expiresAt &&
            order.detectedAt <= order.expiresAt
              ? order.expiresAt + 120_000
              : order.expiresAt;
          const isExpired = Date.now() > effectiveOrderExpiry + 60_000;

          if (isExpired) {
            // Back off checks for expired orders and stuck REFUND_PENDING orders to save RPC/Mongo bandwidth
            const cooldownMs =
              order.status === "REFUND_PENDING"
                ? STUCK_REFUND_COOLDOWN_MS
                : EXPIRED_RECHECK_COOLDOWN_MS;
            if (!canCheckWithCooldown(`expired:${order.swapId}`, cooldownMs)) {
              return;
            }

            // Single tri-state balance check: if confirmed empty (false), mark EXPIRED immediately so we never poll abandoned addresses for another hour!
            const hasFundsState = await checkProxyDepositFundsTriState(order);
            if (hasFundsState === false) {
              if (order.status === "PENDING_DEPOSIT" || order.status === "DETECTED") {
                if ((order.relayerGasAdvanceCount || 0) > 0 && order.encryptedPrivateKey) {
                  const expChain = normalizeChain(order.chain) || order.chain.toLowerCase();
                  if (expChain === "polygon" || expChain === "base" || expChain === "bsc" || expChain === "arb") {
                    try {
                      const rawK = getDecryptedProxyPrivateKey(order);
                      const pAcc = privateKeyToAccount(rawK);
                      const pCli = getPublicClientForChain(expChain);
                      const wCli = getWalletClientForChain(expChain, pAcc);
                      await sweepProxyNativeDustToRelayer(expChain, pCli, wCli, pAcc);
                    } catch {}
                  }
                }
                await updateProxySwapOrder(order.swapId, { status: "EXPIRED" });
                if (order.paylinkId) {
                  import("./paylinkStore")
                    .then((m) => m.unlockPaylinkIfFailed(order.paylinkId!, order.swapId))
                    .catch(() => {});
                }
                processed++;
              }
              return;
            }
            if (hasFundsState === null) {
              // Transient RPC error while checking balance; retry on next tick
              return;
            }

            // Atomically claim order for refund so expired-order auto-refund cannot race with payout
            const claimedRefund = await claimOrderForRefund(order.swapId);
            if (!claimedRefund) {
              return;
            }

            try {
              // Free refund if delayed/blocked by a system/relayer/RPC fault on our end;
              // deduct ~$0.02 gas-recovery fee only for user-caused late/expired or under-deposited sends.
              const hadSystemFault = Boolean(
                claimedRefund.forwardTxHash ||
                  (claimedRefund.error &&
                    /relayer|rpc|empty|rever|timeout|busy|unavailable|oracle|paused|velocity/i.test(
                      claimedRefund.error
                    ))
              );
              const refundRes = await recoverProxyDeposit(claimedRefund.proxyDepositAddress, {
                action: "refund",
                chargeRefundGasFee: !hadSystemFault,
              });
              if (refundRes.success) {
                console.log(
                  `[ProxySweeperDaemon] Automatically refunded expired deposit for order ${order.swapId} to user ${order.refundTo}. Tx: ${refundRes.txHash}`
                );
                if (claimedRefund.paylinkId) {
                  import("./paylinkStore")
                    .then((m) =>
                      m.unlockPaylinkIfFailed(claimedRefund.paylinkId!, claimedRefund.swapId)
                    )
                    .catch(() => {});
                }
                processed++;
              } else {
                await updateProxySwapOrder(order.swapId, {
                  status: "REFUND_PENDING",
                  error: refundRes.message || "Proxy holds deposited funds requiring refund",
                });
              }
            } catch (refundErr: any) {
              await updateProxySwapOrder(order.swapId, {
                status: "REFUND_PENDING",
                error: refundErr?.message || "Automatic refund failed; queued for retry",
              });
            }
          } else {
            // Order is active within deadline -> attempt liquidity pool fulfillment or Solver forward sweep
            if (order.fulfillmentMode === "INTERNAL_POOL") {
              const { processInternalLiquidityOrder } = await import("./liquidityEngine");
              const res = await processInternalLiquidityOrder(order);
              if (res.status === "SETTLED" || res.status === "REFUNDED") processed++;
            } else {
              const res = await checkAndForwardProxyDeposit(order);
              if (res.status === "FORWARDED") processed++;
            }
          }
        } catch (itemErr) {
          console.warn(`[ProxySweeperDaemon] Error sweeping order ${order.swapId}:`, itemErr);
        }
      };

      for (let i = 0; i < pendingOrders.length; i += SWEEPER_BATCH_CONCURRENCY) {
        if (Date.now() - sweeperTickStartedAt > SWEEPER_TICK_BUDGET_MS) {
          break;
        }
        const batch = pendingOrders.slice(i, i + SWEEPER_BATCH_CONCURRENCY);
        checked += batch.length;
        await Promise.allSettled(batch.map((ord) => processOnePendingOrder(ord)));
      }
    }

    // Phase 3: Retry pending single-sweeps for already-SETTLED internal liquidity orders
    const pendingInternalSweeps = await getPendingInternalSweeps(10);
    if (pendingInternalSweeps && pendingInternalSweeps.length > 0) {
      checked += pendingInternalSweeps.length;
      const { sweepInternalProxyToLiquidityWallet } = await import("./liquidityEngine");
      for (const order of pendingInternalSweeps) {
        if (!canCheckWithCooldown(`isweep:${order.swapId}`, EXPIRED_RECHECK_COOLDOWN_MS)) {
          continue;
        }
        try {
          const sweepRes = await sweepInternalProxyToLiquidityWallet(order);
          if (sweepRes.swept) processed++;
        } catch (sweepErr) {
          console.warn(`[ProxySweeperDaemon] Pending liquidity sweep retry warning for ${order.swapId}:`, sweepErr);
        }
      }
    }

    // Phase 2: Monitor FORWARDED orders for upstream solver settlement & credit uncredited SETTLED partner fees
    const forwardedOrUncredited = await getForwardedOrUncreditedProxyOrders(25);
    if (forwardedOrUncredited && forwardedOrUncredited.length > 0) {
      checked += forwardedOrUncredited.length;
      for (const order of forwardedOrUncredited) {
        try {
          if (order.status === "SETTLED" && !order.feeCredited) {
            await creditPartnerFeeOnSettlement(order);
            processed++;
          } else if (order.status === "FORWARDED" && order.solverDepositAddress) {
            // Poll fast for fresh swaps (<10m), back off to 2m for long-running swaps
            if (
              Date.now() - order.createdAt > 10 * 60_000 &&
              !canCheckWithCooldown(`fwd:${order.swapId}`, OLD_FORWARDED_POLL_COOLDOWN_MS)
            ) {
              continue;
            }
            const reconciled = await reconcileForwardedSolverOrder(order);
            if (reconciled.status !== "FORWARDED") {
              processed++;
            }
          }
        } catch (settleErr) {
          console.warn(`[ProxySweeperDaemon] Settlement check warning for ${order.swapId}:`, settleErr);
        }
      }
    }

    // Phase 4: Poll active same-asset direct Paylink watches so invoices mark PAID even if browser closed
    try {
      const { pollActiveDirectPaylinkWatches } = await import("./paylinkDirectWatcher");
      processed += await pollActiveDirectPaylinkWatches(15);
    } catch (directPollErr) {
      console.warn("[ProxySweeperDaemon] Direct paylink watch polling warning:", directPollErr);
    }

    // Phase 4b: Reconcile any in-flight automatic partner payouts (never re-sends funds)
    try {
      const { reconcileStuckAutoPayouts } = await import("./partnerAutoPayout");
      processed += await reconcileStuckAutoPayouts();
    } catch (autoPayoutErr) {
      console.warn("[ProxySweeperDaemon] Auto partner payout reconcile warning:", autoPayoutErr);
    }

    // Phase 5: Automatic once-daily 24h Discord review (0ms in-memory check after day is sent)
    maybeSendDailyDiscordReview().catch(() => {});
  } catch (daemonErr) {
    console.warn("[ProxySweeperDaemon] Sweeper tick error:", daemonErr);
  } finally {
    isSweeperTickActive = false;
  }

  return { checked, processed };
}

function scheduleSweeperTick(delayMs: number, isIdle: boolean) {
  if (sweeperTimeout) {
    clearTimeout(sweeperTimeout);
    sweeperTimeout = null;
  }
  sweeperIsIdleMode = isIdle;
  sweeperTimeout = setTimeout(async () => {
    sweeperTimeout = null;
    const { checked, processed } = await runProxySweeperTick();
    const hasWork = checked > 0 || processed > 0;
    scheduleSweeperTick(
      hasWork ? SWEEPER_ACTIVE_INTERVAL_MS : SWEEPER_IDLE_INTERVAL_MS,
      !hasWork
    );
  }, delayMs);
  if (sweeperTimeout && typeof (sweeperTimeout as any).unref === "function") {
    (sweeperTimeout as any).unref();
  }
}

export function ensureProxySweeperDaemonRunning() {
  // Vercel serverless freezes functions between requests; sweeps run via /api/health?sweep=1 cron
  if (process.env.VERCEL === "1") return;
  if (sweeperTimeout) return;

  console.log(
    `[ProxySweeperDaemon] Starting adaptive background sweeper (active: ${SWEEPER_ACTIVE_INTERVAL_MS}ms, idle: ${SWEEPER_IDLE_INTERVAL_MS}ms)...`
  );

  scheduleSweeperTick(SWEEPER_ACTIVE_INTERVAL_MS, false);
}

/**
 * Resets an idle sweeper timer back to active cadence immediately when a new swap is created.
 */
export function wakeProxySweeperDaemon() {
  if (process.env.VERCEL === "1") return;
  if (!sweeperTimeout) {
    ensureProxySweeperDaemonRunning();
    return;
  }
  if (sweeperIsIdleMode) {
    scheduleSweeperTick(SWEEPER_ACTIVE_INTERVAL_MS, false);
  }
}

// Auto-start daemon when module loads
try {
  ensureProxySweeperDaemonRunning();
} catch (e) {
  // Safe fallback
}

/**
 * Sweeps stranded native gas dust from past proxy wallets back to the relayer gas tank.
 * Can be called manually by admin or periodically to recycle all unspent POL/BNB/ETH.
 */
export async function sweepAllProxyDustToRelayer(
  chainKey: string = "polygon",
  limit: number = 50
): Promise<{
  success: boolean;
  totalSweptFormatted: string;
  sweptCount: number;
  skippedCount: number;
  details: Array<{ address: string; amount: string; txHash?: string }>;
}> {
  const normChain = normalizeChain(chainKey) || chainKey.toLowerCase();
  const publicClient = getPublicClientForChain(normChain);
  const relayer = getRelayerWalletClientForChain(normChain);
  const relayerAddress = relayer.account.address;
  const nativeSym = normChain === "polygon" ? "POL" : normChain === "bsc" ? "BNB" : "ETH";

  const orders = await getRecentProxyOrders(limit);
  const TERMINAL_DUST_STATUSES = new Set(["SETTLED", "FORWARDED", "EXPIRED", "REFUNDED"]);
  const NATIVE_ASSETS = new Set(["ETH", "BNB", "POL", "MATIC"]);
  const nowMs = Date.now();
  const chainOrders = orders.filter((o) => {
    if ((normalizeChain(o.chain) || o.chain.toLowerCase()) !== normChain || !o.encryptedPrivateKey) {
      return false;
    }
    if (!TERMINAL_DUST_STATUSES.has(o.status)) return false;
    if (nowMs - (o.createdAt || 0) < 30 * 60_000) return false;
    if (NATIVE_ASSETS.has(normalizeOrderFromAsset(o))) return false;
    return true;
  });

  let totalSweptWei = 0n;
  let sweptCount = 0;
  let skippedCount = 0;
  const details: Array<{ address: string; amount: string; txHash?: string }> = [];

  const gasPrice = await publicClient.getGasPrice();
  const sweepGas = 21000n;
  const minGasFloor =
    normChain === "polygon"
      ? 30_000_000_000n
      : normChain === "bsc"
      ? BSC_MIN_GAS_PRICE
      : 0n;
  const calculatedGasPrice = (gasPrice * 115n) / 100n;
  const effectiveGasPrice = calculatedGasPrice > minGasFloor ? calculatedGasPrice : minGasFloor;
  const txGasCost = sweepGas * effectiveGasPrice;
  const minThreshold = (txGasCost * 13n) / 10n; // Needs at least 1.3x gas cost to be worth sweeping
  const maxDustWei = normChain === "polygon" ? parseUnits("0.25", 18) : parseUnits("0.01", 18);

  for (const order of chainOrders) {
    try {
      const rawKey = getDecryptedProxyPrivateKey(order);
      const proxyAccount = privateKeyToAccount(rawKey);
      const balance = await publicClient.getBalance({ address: proxyAccount.address });

      if (balance <= minThreshold || balance > maxDustWei) {
        skippedCount++;
        continue;
      }

      const valueToSend = balance - txGasCost;
      const walletClient = getWalletClientForChain(normChain, proxyAccount);

      const txHash = await walletClient.sendTransaction({
        account: proxyAccount,
        to: relayerAddress,
        value: valueToSend,
        gas: sweepGas,
        gasPrice: effectiveGasPrice,
        type: "legacy",
      });

      await publicClient.waitForTransactionReceipt({ hash: txHash as `0x${string}` }).catch(() => {});
      totalSweptWei += valueToSend;
      sweptCount++;
      details.push({
        address: proxyAccount.address,
        amount: `${formatUnits(valueToSend, 18)} ${nativeSym}`,
        txHash,
      });
      console.log(`[RecycleDust] ✓ Recycled ${formatUnits(valueToSend, 18)} ${nativeSym} from ${proxyAccount.address} -> relayer: ${txHash}`);
    } catch (e: any) {
      console.warn(`[RecycleDust] Failed to sweep ${order.proxyDepositAddress}:`, e?.message || e);
    }
  }

  return {
    success: true,
    totalSweptFormatted: `${formatUnits(totalSweptWei, 18)} ${nativeSym}`,
    sweptCount,
    skippedCount,
    details,
  };
}

