/**
 * ZkPay Public Swap Router & 50/50 Fee Settlement Engine
 * 
 * Routes multi-chain swaps through NEAR Intents 1Click protocol with:
 * - 50/50 custom fee split between ZkPay Treasury and Partner Recipient
 * - Destination-chain-aware treasury addresses (fees paid in destination asset)
 * - Curated token allowlist (only ZkPay-approved tokens exposed)
 * - Fixed NEAR Intents protocol fee accounting (25 bps overhead without key)
 * - Safe clamping to guarantee compliance with NEAR Intents 500 bps appFees limit
 * - Atomic units validation & pre-flight sanity checks
 * - Sanitized upstream solver error handling (no HTML/Cloudflare leaks)
 * - Multi-chain token collision resolution via chain parameter
 * - In-memory caching for token metadata
 */

import crypto from "crypto";
import {
  SWAP_ALLOWED_TOKENS,
  SWAP_ALLOWED_CHAINS,
  TEMPORARILY_DISABLED_CHAINS,
  TARGET_ASSET,
  CONTRACTS,
  DESTINATION_FALLBACK_ADDRESSES,
  ZERO_FEE_CHAINS,
  isZeroFeeChain,
  resolveChainFromAssetId,
  getFeeRecipientAddress,
  getTreasuryAddressForChain,
  getFallbackDestinationAddress,
  normalizeChain,
} from "@/lib/constants";
import { resolveRefundAddress, isValidAddressForOriginAsset } from "@/lib/refundAddress";
import { generateProxyDepositWallet, isProxySupportedChain, isValidBase58CheckAddress } from "./proxyWallets";
import { getLiquidityWalletAddress, resolveSolverFeeDestination } from "./liquidityWallets";
import { toPublicAssetId, toUpstreamAssetId } from "./upstreamAssets";
import { getRelayerAddress } from "./relayer";
import {
  saveProxySwapOrder,
  getProxyOrderByAddress,
  updateProxySwapOrder,
  countActiveUnpaidPoolOrdersForCaller,
  type ProxySwapOrder,
} from "./proxySwapStore";
import {
  notifyProxySwapSettledToDiscord,
  notifyDirectSwapSettledToDiscord,
} from "./discordNotifier";
import {
  saveDirectSwapOrder,
  getDirectSwapByDepositAddress,
  updateDirectSwapStatus,
} from "./directSwapStore";
import { checkAndForwardProxyDeposit, wakeProxySweeperDaemon } from "./proxyForwarder";
import { creditPartnerFeeOnSettlement } from "./partnerBalanceStore";
import { getLiveTokenPriceUsd, computeTwoCentsAtomic } from "./priceService";
import {
  quoteInternalLiquiditySwap,
  processInternalLiquidityOrder,
} from "./liquidityEngine";

const ONECLICK_API = "https://1click.chaindefuser.com/v0";

// Protocol constants
export const NEAR_INTENTS_PROTOCOL_FEE_BPS = 25; // 0.25% fixed protocol overhead
export const DEFAULT_CUSTOM_FEE_BPS = 200;        // 2.00% default
export const MIN_CUSTOM_FEE_BPS = 170;            // 1.70% strict minimum custom fee
export const MAX_CUSTOM_FEE_BPS = 450;            // 4.50% max custom fee (leaves headroom for 25 bps overhead < 500 bps cap)

// Conditional fixed fee (0.02 units) charged on proxied USDC/USDT API swaps when ZkPay % fee < $0.02.
// Covers relayer-sponsored gas on small swaps. Always goes 100% to the ZkPay treasury (never split with partners).
export const FIXED_STABLE_FEE_CENTS = 2n; // 0.02 = 2 cents

// The solver is quoted this much BELOW the real net amount on wet-run orders. Because the quote is FLEX_INPUT,
// the solver swaps 100% of what actually arrives. A 3.5% buffer (350 bps) allows the user to deposit
// 2-3% less (and absorbs miner fees, gas reserves, and wallet send variances) without the solver
// ever rejecting the deposit as INCOMPLETE_DEPOSIT.
export const FLEX_INPUT_BUFFER_BPS = 350; // 3.5% (tolerates 2-3% deposit shortfall + miner fees)

// Default EVM treasury address (used when origin chain isn't specified or is EVM)
export const ZKPAY_TREASURY_ADDRESS =
  process.env.NEXT_PUBLIC_DEPOSIT_FEE_RECIPIENT ||
  process.env.NEXT_PUBLIC_TREASURY_ADDRESS ||
  CONTRACTS.TREASURY ||
  "0xb856b24fb054135deba5e0309edd31ed6a8afbe2";

const EVM_CHAINS = new Set(["base", "arb", "polygon", "bsc", "eth"]);

/**
 * Validates that a fee recipient address is valid ON THE GIVEN CHAIN.
 * Strict: an EVM address is rejected for Solana/LTC/BTC/Tron and vice versa.
 * Fees are paid in the origin asset on the origin chain, so pass the ORIGIN chain.
 */
export function isValidFeeRecipient(address?: string | null, chain?: string | null): boolean {
  if (!address || typeof address !== "string") return false;
  const clean = address.trim();
  const c = normalizeChain(chain);
  if (!c) return false;

  if (EVM_CHAINS.has(c)) return /^0x[a-fA-F0-9]{40}$/.test(clean);
  if (c === "sol") return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(clean);
  if (c === "tron") return /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(clean);
  if (c === "ltc") {
    return /^[LM][1-9A-HJ-NP-Za-km-z]{26,33}$/.test(clean) || /^ltc1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{39,59}$/.test(clean);
  }
  if (c === "btc") {
    return /^[13][1-9A-HJ-NP-Za-km-z]{25,34}$/.test(clean) || /^bc1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{39,59}$/.test(clean);
  }
  return false;
}

/**
 * Looks up symbol + decimals for a curated origin asset.
 */
export function getOriginTokenMeta(originAssetId: string): { symbol: string; decimals: number } | null {
  const pubId = toPublicAssetId(originAssetId);
  const lower = pubId.toLowerCase();
  const t = SWAP_ALLOWED_TOKENS.find(
    (x) => x.assetId === pubId || x.assetId.toLowerCase() === lower
  );
  return t ? { symbol: t.symbol, decimals: t.decimals } : null;
}

export interface UpfrontFeeBreakdown {
  zkpayPercentFee: bigint; // ZkPay share of the % fee
  partnerFee: bigint;      // Partner share of the % fee
  fixedFee: bigint;        // Conditional 0.02 USDC/USDT when zkpayPercentFee < $0.02 (ZkPay only)
  zkpayFee: bigint;        // zkpayPercentFee + fixedFee -> treasury
  totalFee: bigint;        // zkpayFee + partnerFee
  netSwapAmount: bigint;   // What the proxy actually forwards to the solver
  solverQuoteAmount: bigint; // What we quote the solver for (net minus 1% FLEX buffer)
}

/**
 * Single source of truth for upfront fee math on proxied API swaps.
 */
export function computeUpfrontFees(
  totalAtomic: bigint,
  feeSplit: FeeSplitResult,
  originAssetId: string,
  originPriceUsd?: number | null
): UpfrontFeeBreakdown {
  if (feeSplit.isDirectRoute) {
    return {
      zkpayPercentFee: 0n,
      partnerFee: 0n,
      fixedFee: 0n,
      zkpayFee: 0n,
      totalFee: 0n,
      netSwapAmount: totalAtomic,
      solverQuoteAmount: totalAtomic,
    };
  }

  const meta = getOriginTokenMeta(originAssetId);
  const partnerFee = feeSplit.partnerFeeBps > 0
    ? (totalAtomic * BigInt(feeSplit.partnerFeeBps)) / 10000n
    : 0n;
  const zkpayPercentFee = (totalAtomic * BigInt(feeSplit.zkpayFeeBps)) / 10000n;
  const twoCentsUnits = meta
    ? computeTwoCentsAtomic(meta.symbol, meta.decimals, originPriceUsd)
    : 0n;
  const fixedFee = twoCentsUnits > 0n && zkpayPercentFee < twoCentsUnits ? twoCentsUnits : 0n;
  const zkpayFee = zkpayPercentFee + fixedFee;
  const totalFee = zkpayFee + partnerFee;

  if (totalAtomic <= totalFee) {
    const err: any = new Error(
      fixedFee > 0n
        ? `Amount is too small: it must be larger than the fees (${feeSplit.totalCustomFeeBps / 100}% + ~$0.02 minimum network fee).`
        : `Amount is too small to cover the ${feeSplit.totalCustomFeeBps / 100}% platform fee.`
    );
    err.code = "AMOUNT_BELOW_MINIMUM";
    err.statusCode = 400;
    throw err;
  }

  const netSwapAmount = totalAtomic - totalFee;
  const solverQuoteAmount = (netSwapAmount * BigInt(10000 - FLEX_INPUT_BUFFER_BPS)) / 10000n;

  return { zkpayPercentFee, partnerFee, fixedFee, zkpayFee, totalFee, netSwapAmount, solverQuoteAmount };
}

// Re-export chain & treasury resolution helpers
export {
  resolveChainFromAssetId,
  getFeeRecipientAddress,
  getTreasuryAddressForChain,
  getFallbackDestinationAddress,
  normalizeChain,
  isZeroFeeChain,
};

/**
 * Calculates optimal quote deadline duration in milliseconds based on origin chain block time and PoW variance.
 * Proof-of-work chains (BTC, LTC) require longer windows to prevent solvers from timing out
 * while awaiting multi-minute block confirmations and Poisson mining variance.
 */
export function getQuoteDurationMs(originChain?: string): number {
  const c = originChain ? normalizeChain(originChain) : "";
  if (c === "btc") {
    return 90 * 60 * 1000; // 90 mins for Bitcoin (10-min block target + confirmations + Poisson variance)
  }
  if (c === "ltc") {
    return 45 * 60 * 1000; // 45 mins for Litecoin (2.5-min block target + confirmations + Poisson variance)
  }
  if (c === "eth") {
    return 30 * 60 * 1000; // 30 mins for Ethereum L1 (gas re-pricing & block time)
  }
  // Fast L2s and L1s (Solana, Base, Arbitrum, Polygon, BSC, Tron): 15 mins is plenty
  return 15 * 60 * 1000;
}

/**
 * Generates an ISO deadline timestamp tailored for the origin blockchain.
 */
export function getQuoteDeadline(originChain?: string): string {
  return new Date(Date.now() + getQuoteDurationMs(originChain)).toISOString();
}

export interface ExecutionTransfer {
  purpose: "PLATFORM_FEE" | "PARTNER_FEE" | "SWAP_DEPOSIT";
  recipient: string | null;
  amount: string;
}

export interface ExecutionPlan {
  isDirectRoute: boolean;
  type: "DIRECT_DEPOSIT" | "UPFRONT_FEE_SPLIT";
  totalAmountIn: string;
  netSwapAmount: string;
  feeAmount: string;
  feeAsset: string;
  treasuryAddress: string | null;
  partnerFeeRecipient: string | null;
  depositAddress: string | null;
  transfers: ExecutionTransfer[];
}

export interface FeeSplitResult {
  totalCustomFeeBps: number;
  zkpayFeeBps: number;
  partnerFeeBps: number;
  partnerFeeRecipient: string | null;
  networkProtocolFeeBps: number;
  totalDeductionsBps: number;
  appFees: { recipient: string; fee: number }[];
  treasuryAddress: string;
  isDirectRoute: boolean;
  feeSettlementNote: string;
}

/**
 * Computes upfront fee split between ZkPay Treasury and Partner.
 * 
 * Rules:
 * 1. Ethereum L1 and Bitcoin -> Direct route with 0% platform fee to protect users from high gas.
 * 2. L2s (Base, Arbitrum, Polygon, BSC) and low-fee L1s (Solana, Litecoin, Tron) -> Upfront fee collection in source asset.
 * 3. appFees sent to NEAR Intents is ALWAYS [] to bypass NEAR's $1,000 threshold and ensure instant payout.
 */
export function calculateFeeSplit(
  requestedFeeBps?: number | null,
  partnerFeeRecipient?: string | null,
  originChain?: string | null,
  fromAsset?: string | null,
  hasPartnerAttribution?: boolean
): FeeSplitResult {
  const normChain = normalizeChain(originChain);

  // RULE 1: Direct Route, 0% Platform Fee
  // Applied to:
  // - Zero-fee chains (Ethereum L1, Bitcoin) to protect users from high gas.
  // - Any chain or asset that does NOT use Single-Transfer Proxy (Tron, Solana SPL tokens, etc.)
  //   so 100% of user deposit routes directly to Near Intents solvers with 0 amount mismatch and 0 risk of stuck funds!
  if (isZeroFeeChain(normChain) || !isProxySupportedChain(normChain, fromAsset)) {
    return {
      totalCustomFeeBps: 0,
      zkpayFeeBps: 0,
      partnerFeeBps: 0,
      partnerFeeRecipient: null,
      networkProtocolFeeBps: NEAR_INTENTS_PROTOCOL_FEE_BPS,
      totalDeductionsBps: NEAR_INTENTS_PROTOCOL_FEE_BPS,
      appFees: [],
      treasuryAddress: "",
      isDirectRoute: true,
      feeSettlementNote: `Direct route enabled (0% platform fee) on ${normChain || "origin chain"} to eliminate extra hops and ensure 100% direct solver routing.`,
    };
  }

  // RULE 2 & 3: Low-fee L2s (Base, Arbitrum, Polygon, BSC) and low-fee L1s (Solana, Litecoin)
  let totalCustom = typeof requestedFeeBps === "number" && !isNaN(requestedFeeBps)
    ? Math.round(requestedFeeBps)
    : DEFAULT_CUSTOM_FEE_BPS;

  totalCustom = Math.max(MIN_CUSTOM_FEE_BPS, Math.min(MAX_CUSTOM_FEE_BPS, totalCustom));

  const cleanPartnerRecipient = partnerFeeRecipient?.trim() || null;
  const treasuryAddress = getTreasuryAddressForChain(normChain);

  let zkpayFeeBps: number;
  let partnerFeeBps: number;

  if (cleanPartnerRecipient || hasPartnerAttribution) {
    zkpayFeeBps = Math.floor(totalCustom / 2);
    partnerFeeBps = totalCustom - zkpayFeeBps;
  } else {
    zkpayFeeBps = totalCustom;
    partnerFeeBps = 0;
  }

  // Upfront fee collection: 100% swept to Treasury on-chain, partner's 50% share credited in USD upon swap settlement.
  return {
    totalCustomFeeBps: totalCustom,
    zkpayFeeBps,
    partnerFeeBps,
    partnerFeeRecipient: cleanPartnerRecipient,
    networkProtocolFeeBps: NEAR_INTENTS_PROTOCOL_FEE_BPS,
    totalDeductionsBps: NEAR_INTENTS_PROTOCOL_FEE_BPS + totalCustom,
    appFees: [],
    treasuryAddress,
    isDirectRoute: false,
    feeSettlementNote: `100% of fee is collected on origin chain (${normChain || "L2"}) to ZkPay Treasury. Partner 50% share is converted to USD at the live CoinGecko rate upon swap settlement and credited to the Partner Portal balance ($1.00 min withdrawal).`,
  };
}

export interface SwapToken {
  assetId: string;
  symbol: string;
  name: string;
  blockchain: string;
  decimals: number;
  contractAddress?: string;
  priceUsd?: number;
  iconUrl?: string;
}

let tokenCache: { tokens: SwapToken[]; timestamp: number } | null = null;
const TOKEN_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes


// Build the allowlist assetId set for fast lookups
const ALLOWED_ASSET_IDS = new Set(SWAP_ALLOWED_TOKENS.map((t) => t.assetId));

/**
 * Fetches supported tokens from NEAR Intents, then filters against ZkPay's curated allowlist.
 * Only tokens in SWAP_ALLOWED_TOKENS (constants.ts) are returned.
 */
export async function getSupportedTokens(chain?: string | null): Promise<SwapToken[]> {
  const now = Date.now();
  const normalizedTargetChain = normalizeChain(chain);

  if (tokenCache && now - tokenCache.timestamp < TOKEN_CACHE_TTL_MS) {
    return filterTokensByChain(tokenCache.tokens, normalizedTargetChain);
  }

  // Start with our curated allowlist as the base
  const allowlistTokens: SwapToken[] = SWAP_ALLOWED_TOKENS.map((d) => ({
    assetId: d.assetId,
    symbol: d.symbol,
    name: d.name,
    blockchain: d.blockchain,
    decimals: d.decimals,
    iconUrl: `https://raw.githubusercontent.com/trustwallet/assets/master/blockchains/${d.blockchain}/info/logo.png`,
  }));

  try {
    // Fetch remote tokens to enrich with live data (icons, prices, contract addresses)
    const res = await fetch(`${ONECLICK_API}/tokens`, {
      method: "GET",
      headers: buildSolverHeaders(),
      next: { revalidate: 300 },
    });

    if (res.ok) {
      const text = await res.text();
      if (!text.trim().startsWith("<") && !text.includes("<!DOCTYPE")) {
        const data = JSON.parse(text);
        const rawList: any[] = Array.isArray(data) ? data : data?.tokens || [];

        // Build a map of remote token data keyed by assetId
        const remoteMap = new Map<string, any>();
        for (const t of rawList) {
          if (t.assetId) remoteMap.set(t.assetId, t);
        }

        // Enrich our allowlist tokens with remote data (icons, prices, contract addresses)
        const enrichedTokens: SwapToken[] = allowlistTokens.map((local) => {
          const remote =
            remoteMap.get(toUpstreamAssetId(local.assetId)) || remoteMap.get(local.assetId);
          if (!remote) return local;
          return {
            ...local,
            contractAddress: remote.contractAddress || undefined,
            priceUsd: typeof remote.price === "number" ? remote.price : undefined,
            iconUrl: remote.iconUrl || local.iconUrl,
          };
        });

        tokenCache = { tokens: enrichedTokens, timestamp: now };
        return filterTokensByChain(enrichedTokens, normalizedTargetChain);
      }
    }
  } catch (err) {
    console.warn("[SwapRouter] Remote tokens query skipped, using allowlist defaults:", err);
  }

  tokenCache = { tokens: allowlistTokens, timestamp: now };
  return filterTokensByChain(allowlistTokens, normalizedTargetChain);
}

function filterTokensByChain(tokens: SwapToken[], chain?: string | null): SwapToken[] {
  if (!chain || chain.trim() === "" || chain === "all") return tokens;
  const targetChain = normalizeChain(chain) || chain.trim().toLowerCase();
  return tokens.filter((t) => normalizeChain(t.blockchain) === targetChain);
}


/**
 * Resolves symbol or partial asset identifier to full NEAR Intents assetId.
 * Supports chainHint to resolve multi-chain token collisions (e.g. USDC on Solana vs Arbitrum).
 */
export async function resolveAssetId(symbolOrAssetId: string, chainHint?: string | null): Promise<string> {
  const query = symbolOrAssetId.trim();
  if (
    query.startsWith("zkp:") ||
    query.startsWith("nep141:") ||
    query.startsWith("nep245:") ||
    query.startsWith("1cs_v1:")
  ) {
    const canonicalPub = toPublicAssetId(query);
    const allowed = SWAP_ALLOWED_TOKENS.find(
      (t) => t.assetId === canonicalPub || t.assetId.toLowerCase() === canonicalPub.toLowerCase()
    );
    if (!allowed) {
      const err: any = new Error(
        `Asset '${query}' is not in ZkPay's supported token allowlist. Use GET /api/v1/swap/tokens to inspect supported assetIds.`
      );
      err.code = "UNSUPPORTED_ASSET";
      err.statusCode = 400;
      throw err;
    }
    return allowed.assetId;
  }

  const allTokens = await getSupportedTokens();
  const upper = query.toUpperCase();
  const normalizedChain = normalizeChain(chainHint);

  // 1. Check for composite symbol_chain formats: e.g. "USDT_POLYGON", "USDC_BASE", "USDT-TRON", "USDC/SOL"
  const separatorMatch = query.match(/^([a-zA-Z0-9$]+)[_\-\.\/]([a-zA-Z0-9]+)$/);
  if (separatorMatch) {
    const parsedSym = separatorMatch[1].toUpperCase();
    const parsedChain = normalizeChain(separatorMatch[2]);
    if (parsedChain) {
      const match = allTokens.find(
        (t) => t.symbol === parsedSym && normalizeChain(t.blockchain) === parsedChain
      );
      if (match) return match.assetId;
    }
  }

  // 2. Try matching symbol AND normalized chain hint if provided
  if (normalizedChain) {
    const matchWithChain = allTokens.find(
      (t) => t.symbol === upper && normalizeChain(t.blockchain) === normalizedChain
    );
    if (matchWithChain) return matchWithChain.assetId;
  }

  // 3. Multi-chain stablecoin defaults
  if (upper === "USDC") {
    if (normalizedChain === "sol") {
      const solUsdc = allTokens.find((t) => t.symbol === "USDC" && normalizeChain(t.blockchain) === "sol");
      if (solUsdc) return solUsdc.assetId;
    }
    if (normalizedChain === "arb") {
      const arbUsdc = allTokens.find((t) => t.symbol === "USDC" && normalizeChain(t.blockchain) === "arb");
      if (arbUsdc) return arbUsdc.assetId;
    }
    if (normalizedChain === "polygon") {
      const polyUsdc = allTokens.find((t) => t.symbol === "USDC" && normalizeChain(t.blockchain) === "polygon");
      if (polyUsdc) return polyUsdc.assetId;
    }
    if (normalizedChain === "eth") {
      const ethUsdc = allTokens.find((t) => t.symbol === "USDC" && normalizeChain(t.blockchain) === "eth");
      if (ethUsdc) return ethUsdc.assetId;
    }
    return TARGET_ASSET.assetId; // Base USDC default
  }

  if (upper === "USDT") {
    if (normalizedChain) {
      const matchUsdt = allTokens.find((t) => t.symbol === "USDT" && normalizeChain(t.blockchain) === normalizedChain);
      if (matchUsdt) return matchUsdt.assetId;
    }
    // Preferred default for USDT if chain is omitted: Tron TRC20 USDT
    const tronUsdt = allTokens.find((t) => t.symbol === "USDT" && normalizeChain(t.blockchain) === "tron");
    if (tronUsdt) return tronUsdt.assetId;
  }

  // Composite multi-chain USDT aliases (e.g. USDT_POLYGON, USDT-POL)
  if (
    upper === "USDT_POLYGON" ||
    upper === "USDT-POLYGON" ||
    upper === "USDT_POL" ||
    upper === "USDT-POL" ||
    upper === "USDTPOLYGON" ||
    upper === "USDTPOL" ||
    upper === "USDT_MATIC" ||
    upper === "USDT-MATIC" ||
    upper === "USDTMATIC"
  ) {
    const polygonUsdt = allTokens.find((t) => t.symbol === "USDT" && normalizeChain(t.blockchain) === "polygon");
    if (polygonUsdt) return polygonUsdt.assetId;
  }

  if (
    upper === "USDC_POLYGON" ||
    upper === "USDC-POLYGON" ||
    upper === "USDC_POL" ||
    upper === "USDC-POL" ||
    upper === "USDCPOLYGON" ||
    upper === "USDCPOL" ||
    upper === "USDC_MATIC" ||
    upper === "USDC-MATIC" ||
    upper === "USDCMATIC"
  ) {
    const polygonUsdc = allTokens.find((t) => t.symbol === "USDC" && normalizeChain(t.blockchain) === "polygon");
    if (polygonUsdc) return polygonUsdc.assetId;
  }

  // 4. Fallback defaults for common coins
  if (upper === "BTC") return "zkp:btc:BTC";
  if (upper === "ETH") {
    if (normalizedChain === "base") {
      const baseEth = allTokens.find((t) => t.symbol === "ETH" && normalizeChain(t.blockchain) === "base");
      if (baseEth) return baseEth.assetId;
    }
    return "zkp:eth:ETH";
  }
  if (upper === "SOL") return "zkp:sol:SOL";

  // 5. Exact symbol match from supported tokens list
  const match = allTokens.find((t) => t.symbol === upper);
  if (match) return match.assetId;

  const err: any = new Error(
    `Asset '${symbolOrAssetId}' not found. Use GET /api/v1/swap/tokens to inspect supported assetIds, or pass 'chain' parameter (e.g. ?fromAsset=${symbolOrAssetId}&chain=polygon).`
  );
  err.code = "UNSUPPORTED_ASSET";
  err.statusCode = 400;
  throw err;
}

/**
 * Normalizes and validates swap amount.
 * - Handles both atomic units (e.g. 50000000 for 50 USDC, 10000000000000000 for 0.01 ETH)
 *   and human decimal units (e.g. "0.01", "50.0", "1.5"), automatically converting human
 *   floats into atomic units.
 * - Accurately resolves token metadata (symbol + decimals) so multi-chain stablecoins on Ethereum
 *   (USDC/USDT, 6 decimals) are NEVER incorrectly evaluated against 18-decimal ETH wei thresholds.
 * - Enforces minimum solver trade volume threshold (~$0.05 USD).
 */
export function normalizeAndValidateSwapAmount(amountStr: string, originAssetId: string): string {
  let clean = (amountStr || "").trim();
  if (!clean) {
    const err: any = new Error("Amount must be a positive non-zero number in atomic or decimal units.");
    err.code = "INVALID_AMOUNT";
    err.statusCode = 400;
    throw err;
  }

  const meta = getOriginTokenMeta(originAssetId);
  const decimals = meta?.decimals ?? 18;
  const symbol = (meta?.symbol || "").toUpperCase();

  // If provided in human decimal units (e.g. "0.01", "1.5"), cleanly convert to atomic units
  if (clean.includes(".")) {
    const [whole = "0", frac = ""] = clean.split(".");
    const paddedFrac = frac.slice(0, decimals).padEnd(decimals, "0");
    const combined = `${whole}${paddedFrac}`.replace(/^0+/, "") || "0";
    clean = combined;
  }

  if (!/^\d+$/.test(clean) || clean === "0") {
    const err: any = new Error("Amount must be a positive non-zero integer string in atomic units.");
    err.code = "INVALID_AMOUNT";
    err.statusCode = 400;
    throw err;
  }

  let val = BigInt(clean);

  // If a user passed a tiny integer (e.g. "1" or "2" for ETH or SOL) intended as human units:
  if (decimals >= 9 && val > 0n && val <= 1000n) {
    val = val * (10n ** BigInt(decimals));
    clean = val.toString();
  }

  // Check minimum solver trade threshold (~$0.05 USD) per token type:
  if (symbol === "USDC" || symbol === "USDT") {
    // 6 decimals: 1 USD = 1,000,000 atomic units. $0.05 is 50,000 atomic units
    if (val < 50_000n) {
      const err: any = new Error(
        `Amount is below minimum trade threshold ($0.05 USD). Expected at least 50000 atomic units (0.05 ${symbol}).`
      );
      err.code = "AMOUNT_BELOW_MINIMUM";
      err.statusCode = 400;
      throw err;
    }
  } else if (symbol === "ETH") {
    // 18 decimals: 1 ETH = 1e18 wei (~$2,500). $0.05 USD is ~2e13 wei.
    if (val < 10_000_000_000_000n) {
      const err: any = new Error(
        "Amount is below minimum trade threshold (~$0.05 USD) or provided in human units instead of atomic units (e.g. wei). Expected atomic units as an integer string (e.g. '10000000000000000' for 0.01 ETH, '20000000000000' for ~0.00002 ETH)."
      );
      err.code = "AMOUNT_BELOW_MINIMUM";
      err.statusCode = 400;
      throw err;
    }
  } else if (symbol === "SOL") {
    // 9 decimals: 1 SOL = 1e9 lamports. $0.05 is ~200,000 lamports
    if (val < 200_000n) {
      const err: any = new Error(
        "Amount is below minimum trade threshold (~$0.05 USD) or provided in human units instead of atomic units (e.g. lamports). Expected atomic units as an integer string (e.g. '1000000000' for 1 SOL, '250000' for ~0.00025 SOL)."
      );
      err.code = "AMOUNT_BELOW_MINIMUM";
      err.statusCode = 400;
      throw err;
    }
  } else if (symbol === "BTC") {
    // 8 decimals: 1 BTC = 1e8 satoshis. $0.05 is ~50 satoshis
    if (val < 50n) {
      const err: any = new Error(
        "Amount is below minimum trade threshold (~$0.05 USD) or provided in human units instead of atomic units (e.g. satoshis). Expected atomic units as an integer string (e.g. '100000' for 0.001 BTC, '50' for ~0.0000005 BTC)."
      );
      err.code = "AMOUNT_BELOW_MINIMUM";
      err.statusCode = 400;
      throw err;
    }
  } else if (symbol === "BNB") {
    // 18 decimals: 1 BNB = 1e18 (~$600). $0.05 is ~5e13
    if (val < 50_000_000_000_000n) {
      const err: any = new Error(
        "Amount is below minimum trade threshold (~$0.05 USD). Expected at least 50000000000000 atomic units (~0.0001 BNB)."
      );
      err.code = "AMOUNT_BELOW_MINIMUM";
      err.statusCode = 400;
      throw err;
    }
  } else if (symbol === "TRX") {
    // 6 decimals: 1 TRX = 1e6 sun (~$0.20). $0.05 is ~200,000 sun
    if (val < 100_000n) {
      const err: any = new Error(
        "Amount is below minimum trade threshold (~$0.05 USD). Expected at least 100000 atomic units (~0.1 TRX)."
      );
      err.code = "AMOUNT_BELOW_MINIMUM";
      err.statusCode = 400;
      throw err;
    }
  } else if (symbol === "LTC") {
    // 8 decimals: 1 LTC = 1e8 litoshis (~$80). $0.05 is ~50,000 litoshis
    if (val < 50_000n) {
      const err: any = new Error(
        "Amount is below minimum trade threshold (~$0.05 USD). Expected at least 50000 atomic units (~0.0005 LTC)."
      );
      err.code = "AMOUNT_BELOW_MINIMUM";
      err.statusCode = 400;
      throw err;
    }
  }

  return clean;
}

export function validateSwapAmount(amountStr: string, originAssetId: string): void {
  normalizeAndValidateSwapAmount(amountStr, originAssetId);
}

function buildSolverHeaders(includeApiKey = true): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "Accept": "application/json",
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36 ZkPay/1.0",
  };
  const cleanKey = (process.env.NEAR_INTENTS_API_KEY || "").trim().replace(/^["']|["']$/g, "").trim();
  if (includeApiKey && cleanKey) {
    headers["X-API-Key"] = cleanKey;
    headers["Authorization"] = `Bearer ${cleanKey}`;
  }
  return headers;
}

/**
 * Robust fetch wrapper that guarantees no HTML or Cloudflare errors leak to the client.
 */
async function fetchSolverApi(endpoint: string, options: RequestInit): Promise<any> {
  let response: Response;
  try {
    response = await fetch(endpoint, options);
    const reqHeaders = (options.headers || {}) as Record<string, string>;
    if ((response.status === 401 || response.status === 403) && (reqHeaders["Authorization"] || reqHeaders["X-API-Key"])) {
      console.warn(`[SwapRouter] Upstream solver rejected NEAR_INTENTS_API_KEY (${response.status}); retrying unauthenticated.`);
      response = await fetch(endpoint, { ...options, headers: buildSolverHeaders(false) });
    }
  } catch (networkErr: any) {
    const err: any = new Error("The decentralized solver network is currently unreachable. Please retry shortly.");
    err.code = "SOLVER_NETWORK_BUSY";
    err.statusCode = 503;
    throw err;
  }

  const responseText = await response.text();
  const trimmed = responseText.trim();

  // Catch upstream HTML / Cloudflare error pages (521 Origin Down, 502/503/504, bot challenges)
  if (
    response.status === 521 ||
    response.status === 502 ||
    response.status === 503 ||
    response.status === 504 ||
    trimmed.startsWith("<") ||
    trimmed.includes("<!DOCTYPE") ||
    trimmed.includes("<html")
  ) {
    const err: any = new Error("The decentralized solver network is temporarily unavailable. Please retry in a moment.");
    err.code = "SOLVER_NETWORK_BUSY";
    err.statusCode = 503;
    throw err;
  }

  let data: any;
  try {
    data = JSON.parse(responseText);
  } catch {
    const err: any = new Error("The decentralized solver network returned an unexpected response format. Please retry in a moment.");
    err.code = "SOLVER_NETWORK_BUSY";
    err.statusCode = 502;
    throw err;
  }

  if (!response.ok) {
    const rawMsg = data.message || (typeof data.error === "string" ? data.error : "Failed to execute request on solver network.");
    const err: any = new Error(rawMsg);
    err.statusCode =
      response.status === 401 || response.status === 403
        ? 503
        : response.status >= 400 && response.status < 500
        ? response.status
        : 502;
    err.rawMessage = rawMsg;

    // Granular solver error classification
    const lowerMsg = rawMsg.toLowerCase();
    const minMatch = rawMsg.match(/try at least\s+(\d+)/i) || rawMsg.match(/minimum\s+.*?(\d+)/i);
    if (minMatch) {
      err.code = "AMOUNT_BELOW_MINIMUM";
      err.minAmountRequired = minMatch[1];
      err.message = `Amount is below solver bridge threshold. Minimum required is ${minMatch[1]} atomic units.`;
    } else if (lowerMsg.includes("amount is too low") || lowerMsg.includes("amount below")) {
      err.code = "AMOUNT_BELOW_MINIMUM";
    } else if (lowerMsg.includes("recipient is not valid") || lowerMsg.includes("invalid recipient")) {
      err.code = "INVALID_RECIPIENT";
      err.message = "Destination recipient address is invalid for the target blockchain.";
    } else if (lowerMsg.includes("refundto") || lowerMsg.includes("refund address")) {
      err.code = "INVALID_REFUND_ADDRESS";
      err.message = "Origin refund address is invalid for the source blockchain.";
    } else if (lowerMsg.includes("appfee") || lowerMsg.includes("fee recipient")) {
      err.code = "INVALID_FEE_RECIPIENT";
      err.message = "Fee recipient address is invalid for the origin blockchain (where fees are carved from input tokens).";
    } else if (lowerMsg.includes("no route") || lowerMsg.includes("liquidity") || lowerMsg.includes("cannot find quote") || lowerMsg.includes("no quote")) {
      err.code = "NO_SOLVER_LIQUIDITY";
      err.message = "Temporary lack of solver liquidity for this token pair or amount. Please adjust trade amount or retry shortly.";
    } else if (lowerMsg.includes("not available") || lowerMsg.includes("quoting for this pair") || lowerMsg.includes("offline")) {
      err.code = "PAIR_UNAVAILABLE";
      err.message = "Quoting for this token pair or destination network is currently unavailable on the solver network (the network may be temporarily offline for maintenance or lacking active solver market makers). Please try another supported chain or stablecoin (e.g. USDC on Base/Solana/Arbitrum or USDT on Tron/Solana).";
    } else {
      err.code = data.code || (response.status === 400 ? "SOLVER_REJECTED" : "SOLVER_ERROR");
    }

    throw err;
  }

  return data;
}

export interface SwapQuoteParams {
  fromAsset: string;
  toAsset?: string;
  chain?: string | null;
  originChain?: string | null;
  destinationChain?: string | null;
  amount: string;
  feeRecipient?: string | null;
  totalFeeBps?: number | null;
  slippageBps?: number | null;
  recipientAddress?: string | null;
  refundTo?: string | null;
  apiKeyId?: string | null;
  partnerUserId?: string | null;
  swapType?: "FLEX_INPUT";
}

const ALLOWED_EXPLORER_HOSTS = new Set([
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
  "tronscan.org",
  "mempool.space",
  "optimistic.etherscan.io",
  "snowtrace.io",
  "gnosisscan.io",
  "lineascan.build",
  "scrollscan.com",
]);

function sanitizeExplorerUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "https:") return null;
    const host = parsed.hostname.toLowerCase();
    const isAllowed =
      ALLOWED_EXPLORER_HOSTS.has(host) ||
      Array.from(ALLOWED_EXPLORER_HOSTS).some((allowed) => host.endsWith(`.${allowed}`));
    return isAllowed ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function validateAddressStrictForAsset(assetId: string, address: string): boolean {
  const trimmed = (address || "").trim();
  if (!isValidAddressForOriginAsset(assetId, trimmed)) return false;

  if (assetId.includes(":ltc") && !trimmed.toLowerCase().startsWith("ltc1")) {
    return isValidBase58CheckAddress(trimmed, [0x30, 0x32]);
  }
  if (assetId.includes(":btc") && !trimmed.toLowerCase().startsWith("bc1")) {
    return isValidBase58CheckAddress(trimmed, [0x00, 0x05]);
  }
  if (assetId.includes(":tron")) {
    return isValidBase58CheckAddress(trimmed, [0x41]);
  }
  return true;
}

function isReservedSystemAddress(address?: string | null): boolean {
  const clean = (address || "").trim();
  if (!clean) return false;
  const cleanLower = clean.toLowerCase();

  const reserved: string[] = [];
  for (const key of ["polygon:USDT", "sol:SOL", "ltc:LTC"] as const) {
    const addr = getLiquidityWalletAddress(key);
    if (addr) reserved.push(addr);
  }
  try {
    const relayerAddr = getRelayerAddress();
    if (relayerAddr) reserved.push(relayerAddr);
  } catch {
    // Relayer env not required for quote-only or direct routes
  }

  return reserved.some((sysAddr) =>
    clean.startsWith("0x") || sysAddr.startsWith("0x")
      ? sysAddr.toLowerCase() === cleanLower
      : sysAddr === clean
  );
}

/**
 * Creates dry quote for previewing rates and fees.
 */
export async function getSwapQuote(params: SwapQuoteParams) {
  const { fromAsset, amount, feeRecipient, totalFeeBps, slippageBps } = params;
  const chainHint = params.chain || params.originChain;

  const originAssetId = await resolveAssetId(fromAsset, chainHint);
  const destinationAssetId = params.toAsset
    ? await resolveAssetId(params.toAsset, params.destinationChain)
    : TARGET_ASSET.assetId;

  if (originAssetId === destinationAssetId) {
    const err: any = new Error("Origin and destination assets cannot be identical.");
    err.code = "SAME_ASSET_SWAP";
    err.statusCode = 400;
    throw err;
  }

  if (params.recipientAddress && params.recipientAddress.trim()) {
    const trimmedRecipient = params.recipientAddress.trim();
    if (!validateAddressStrictForAsset(destinationAssetId, trimmedRecipient)) {
      const err: any = new Error("Destination recipient address is invalid for the target blockchain.");
      err.code = "INVALID_RECIPIENT";
      err.statusCode = 400;
      throw err;
    }
    if (isReservedSystemAddress(trimmedRecipient)) {
      const err: any = new Error("Reserved protocol address cannot be used as swap recipient.");
      err.code = "RESERVED_SYSTEM_ADDRESS";
      err.statusCode = 400;
      throw err;
    }
  }

  if (params.refundTo && params.refundTo.trim()) {
    const trimmedRefund = params.refundTo.trim();
    if (!validateAddressStrictForAsset(originAssetId, trimmedRefund)) {
      const err: any = new Error("Refund address is invalid for the origin blockchain.");
      err.code = "INVALID_REFUND_ADDRESS";
      err.statusCode = 400;
      throw err;
    }
    if (isReservedSystemAddress(trimmedRefund)) {
      const err: any = new Error("Reserved protocol address cannot be used as refund address.");
      err.code = "RESERVED_SYSTEM_ADDRESS";
      err.statusCode = 400;
      throw err;
    }
  }

  // Resolve chains for both origin (fee routing) and destination (settlement)
  const resolvedOriginChain = params.originChain || params.chain || resolveChainFromAssetId(originAssetId) || "base";
  const resolvedDestChain = params.destinationChain || resolveChainFromAssetId(destinationAssetId) || "base";

  if (TEMPORARILY_DISABLED_CHAINS.has(resolvedOriginChain) || TEMPORARILY_DISABLED_CHAINS.has(resolvedDestChain)) {
    const err: any = new Error(
      "Arbitrum (arb) swaps are temporarily disabled while relayer gas is replenished. Please select Base, Polygon, Solana, BSC, or Ethereum."
    );
    err.code = "CHAIN_TEMPORARILY_DISABLED";
    err.statusCode = 503;
    throw err;
  }

  // Validate and normalize swap amount (handles atomic units or human decimals)
  const normalizedAmount = normalizeAndValidateSwapAmount(amount, originAssetId);

  // Fee split is resolved per ORIGIN chain
  const originSymbol = getOriginTokenMeta(originAssetId)?.symbol || fromAsset;
  const hasPartnerAttribution = Boolean(params.partnerUserId || params.apiKeyId || feeRecipient);
  const feeSplit = calculateFeeSplit(totalFeeBps, feeRecipient, resolvedOriginChain, originSymbol, hasPartnerAttribution);

  // Compute upfront fee deduction (single source of truth)
  const originPriceUsd = !feeSplit.isDirectRoute
    ? await getLiveTokenPriceUsd(originSymbol).catch(() => 0)
    : 0;
  const fees = computeUpfrontFees(BigInt(normalizedAmount), feeSplit, originAssetId, originPriceUsd);
  const netSwapAmount = fees.netSwapAmount.toString();
  const feeAmount = fees.totalFee.toString();

  // Ensure effectiveRecipient is ALWAYS valid for the destination chain
  const effectiveRecipient =
    params.recipientAddress?.trim() ||
    getFallbackDestinationAddress(resolvedDestChain);
  const effectiveRefundTo = resolveRefundAddress(originAssetId, params.refundTo, effectiveRecipient, { isDryRun: true });

  const deadline = getQuoteDeadline(resolvedOriginChain);
  const clampedSlippage = Math.max(10, Math.min(500, slippageBps || 100));

  // Attempt internal liquidity pool quote first; automatically fall back to Solver if ineligible
  try {
    const internalQuote = await quoteInternalLiquiditySwap({
      originAssetId,
      destinationAssetId,
      originChain: resolvedOriginChain,
      destinationChain: resolvedDestChain,
      totalAmountIn: normalizedAmount,
      netSwapAmount,
      zkpayFeeAtomic: fees.zkpayFee.toString(),
      slippageBps: clampedSlippage,
    });
    if (
      internalQuote.eligible &&
      internalQuote.amountOutAtomic &&
      internalQuote.amountOutFormatted &&
      internalQuote.minAmountOutAtomic &&
      internalQuote.minAmountOutFormatted
    ) {
      const amountInFormatted = formatHumanAmount(netSwapAmount, originAssetId);
      const executionPlan: ExecutionPlan = {
        isDirectRoute: feeSplit.isDirectRoute,
        type: feeSplit.isDirectRoute ? "DIRECT_DEPOSIT" : "UPFRONT_FEE_SPLIT",
        totalAmountIn: amount.trim(),
        netSwapAmount,
        feeAmount,
        feeAsset: originAssetId,
        treasuryAddress: feeSplit.treasuryAddress || null,
        partnerFeeRecipient: feeSplit.partnerFeeRecipient || null,
        depositAddress: null,
        transfers: feeSplit.isDirectRoute
          ? [
              {
                purpose: "SWAP_DEPOSIT",
                recipient: null,
                amount: amount.trim(),
              },
            ]
          : [
              {
                purpose: "PLATFORM_FEE",
                recipient: feeSplit.treasuryAddress,
                amount: feeAmount,
              },
              {
                purpose: "SWAP_DEPOSIT",
                recipient: null,
                amount: netSwapAmount,
              },
            ],
      };

      return {
        quoteId: `q_${Date.now()}`,
        swapType: "FLEX_INPUT",
        originAsset: originAssetId,
        destinationAsset: destinationAssetId,
        totalAmountIn: amount.trim(),
        netSwapAmount,
        feeAmount,
        amountIn: netSwapAmount,
        amountInFormatted,
        amountOut: internalQuote.amountOutAtomic,
        amountOutFormatted: internalQuote.amountOutFormatted,
        minAmountOut: internalQuote.minAmountOutAtomic,
        minAmountOutFormatted: internalQuote.minAmountOutFormatted,
        executionPlan,
        feeBreakdown: {
          isDirectRoute: feeSplit.isDirectRoute,
          networkProtocolFeeBps: feeSplit.networkProtocolFeeBps,
          totalCustomFeeBps: feeSplit.totalCustomFeeBps,
          feeAmount,
          fixedFeeAmount: fees.fixedFee.toString(),
          zkpayFeeAmount: fees.zkpayFee.toString(),
          partnerFeeAmount: fees.partnerFee.toString(),
          split: {
            zkpayFeeBps: feeSplit.zkpayFeeBps,
            partnerFeeBps: feeSplit.partnerFeeBps,
            partnerFeeRecipient: feeSplit.partnerFeeRecipient,
            treasuryAddress: feeSplit.treasuryAddress,
          },
          totalDeductionsBps: feeSplit.totalDeductionsBps,
          feeSettlementNote: feeSplit.feeSettlementNote,
        },
        slippageBps: clampedSlippage,
        timeEstimateSeconds: internalQuote.timeEstimateSeconds || 30,
        expiresAt: deadline,
      };
    }
  } catch (poolQuoteErr) {
    console.warn("[SwapRouter] Liquidity pool quote fallback to Solver:", poolQuoteErr);
  }

  const payload = {
    dry: true,
    swapType: "FLEX_INPUT",
    slippageTolerance: clampedSlippage,
    originAsset: toUpstreamAssetId(originAssetId),
    depositType: "ORIGIN_CHAIN",
    destinationAsset: toUpstreamAssetId(destinationAssetId),
    recipientType: "DESTINATION_CHAIN",
    amount: netSwapAmount, // Dry-run displays real output estimate for 100% net deposit
    recipient: effectiveRecipient,
    refundTo: effectiveRefundTo,
    refundType: "ORIGIN_CHAIN",
    deadline,
    appFees: [],
  };

  const data = await fetchSolverApi(`${ONECLICK_API}/quote`, {
    method: "POST",
    headers: buildSolverHeaders(),
    body: JSON.stringify(payload),
  });

  if (!data.quote) {
    const err: any = new Error("Solver network did not return a valid quote.");
    err.code = "NO_QUOTE_RETURNED";
    err.statusCode = 502;
    throw err;
  }

  const quote = data.quote;
  const solverFeeDest = !feeSplit.isDirectRoute
    ? await resolveSolverFeeDestination(originAssetId, resolvedOriginChain)
    : null;
  const effectiveTreasuryAddr = solverFeeDest?.address || feeSplit.treasuryAddress;

  const executionPlan: ExecutionPlan = {
    isDirectRoute: feeSplit.isDirectRoute,
    type: feeSplit.isDirectRoute ? "DIRECT_DEPOSIT" : "UPFRONT_FEE_SPLIT",
    totalAmountIn: amount.trim(),
    netSwapAmount,
    feeAmount,
    feeAsset: originAssetId,
    treasuryAddress: effectiveTreasuryAddr || null,
    partnerFeeRecipient: feeSplit.partnerFeeRecipient || null,
    depositAddress: quote.depositAddress,
    transfers: feeSplit.isDirectRoute
      ? [
          {
            purpose: "SWAP_DEPOSIT",
            recipient: quote.depositAddress,
            amount: amount.trim(),
          },
        ]
      : [
          {
            purpose: "PLATFORM_FEE",
            recipient: effectiveTreasuryAddr,
            amount: feeAmount,
          },
          {
            purpose: "SWAP_DEPOSIT",
            recipient: quote.depositAddress,
            amount: netSwapAmount,
          },
        ],
  };

  return {
    quoteId: data.correlationId || `q_${Date.now()}`,
    swapType: "FLEX_INPUT",
    originAsset: originAssetId,
    destinationAsset: destinationAssetId,
    totalAmountIn: amount.trim(),
    netSwapAmount,
    feeAmount,
    amountIn: quote.amountIn || netSwapAmount,
    amountInFormatted: quote.amountInFormatted,
    amountOut: quote.amountOut,
    amountOutFormatted: quote.amountOutFormatted,
    minAmountOut: quote.minAmountOut,
    minAmountOutFormatted: quote.minAmountOutFormatted,
    executionPlan,
    feeBreakdown: {
      isDirectRoute: feeSplit.isDirectRoute,
      networkProtocolFeeBps: feeSplit.networkProtocolFeeBps,
      totalCustomFeeBps: feeSplit.totalCustomFeeBps,
      feeAmount,
      fixedFeeAmount: fees.fixedFee.toString(),
      zkpayFeeAmount: fees.zkpayFee.toString(),
      partnerFeeAmount: fees.partnerFee.toString(),
      split: {
        zkpayFeeBps: feeSplit.zkpayFeeBps,
        partnerFeeBps: feeSplit.partnerFeeBps,
        partnerFeeRecipient: feeSplit.partnerFeeRecipient,
        treasuryAddress: effectiveTreasuryAddr,
      },
      totalDeductionsBps: feeSplit.totalDeductionsBps,
      feeSettlementNote: feeSplit.feeSettlementNote,
    },
    slippageBps: payload.slippageTolerance,
    timeEstimateSeconds: quote.timeEstimate || 45,
    expiresAt: quote.deadline || deadline,
  };
}

export interface CreateSwapParams {
  fromAsset: string;
  toAsset?: string;
  chain?: string | null;
  originChain?: string | null;
  destinationChain?: string | null;
  amount: string;
  recipient: string;
  refundTo?: string | null;
  feeRecipient?: string | null;
  totalFeeBps?: number | null;
  slippageBps?: number | null;
  /** Partner attribution: API key that created this swap (for the /partner dashboard). */
  apiKeyId?: string | null;
  partnerUserId?: string | null;
  source?: "api" | "app";
  swapType?: "FLEX_INPUT";
  callerId?: string | null;
  paylinkId?: string | null;
  paylinkSlug?: string | null;
}

/**
 * Creates live wet swap order with single-use deposit address.
 */
export async function createSwapOrder(params: CreateSwapParams) {
  const { fromAsset, amount, recipient, feeRecipient, totalFeeBps, slippageBps } = params;
  if (!recipient || recipient.trim() === "") {
    const err: any = new Error("Missing required 'recipient' address for destination chain.");
    err.code = "INVALID_RECIPIENT";
    err.statusCode = 400;
    throw err;
  }

  const chainHint = params.chain || params.originChain;
  const originAssetId = await resolveAssetId(fromAsset, chainHint);
  const destinationAssetId = params.toAsset
    ? await resolveAssetId(params.toAsset, params.destinationChain)
    : TARGET_ASSET.assetId;

  if (originAssetId === destinationAssetId) {
    const err: any = new Error("Origin and destination assets cannot be identical.");
    err.code = "SAME_ASSET_SWAP";
    err.statusCode = 400;
    throw err;
  }

  if (!validateAddressStrictForAsset(destinationAssetId, recipient.trim())) {
    const err: any = new Error("Destination recipient address is invalid for the target blockchain.");
    err.code = "INVALID_RECIPIENT";
    err.statusCode = 400;
    throw err;
  }

  if (isReservedSystemAddress(recipient.trim())) {
    const err: any = new Error("Reserved protocol address cannot be used as swap recipient.");
    err.code = "RESERVED_SYSTEM_ADDRESS";
    err.statusCode = 400;
    throw err;
  }

  if (params.refundTo && params.refundTo.trim()) {
    const trimmedRefund = params.refundTo.trim();
    if (!validateAddressStrictForAsset(originAssetId, trimmedRefund)) {
      const err: any = new Error("Refund address is invalid for the origin blockchain.");
      err.code = "INVALID_REFUND_ADDRESS";
      err.statusCode = 400;
      throw err;
    }
    if (isReservedSystemAddress(trimmedRefund)) {
      const err: any = new Error("Reserved protocol address cannot be used as refund address.");
      err.code = "RESERVED_SYSTEM_ADDRESS";
      err.statusCode = 400;
      throw err;
    }
  }

  // Resolve chains for origin (fee routing) and destination (settlement)
  const resolvedOriginChain = params.originChain || params.chain || resolveChainFromAssetId(originAssetId) || "base";
  const resolvedDestChain = params.destinationChain || resolveChainFromAssetId(destinationAssetId) || "base";

  if (TEMPORARILY_DISABLED_CHAINS.has(resolvedOriginChain) || TEMPORARILY_DISABLED_CHAINS.has(resolvedDestChain)) {
    const err: any = new Error(
      "Arbitrum (arb) swaps are temporarily disabled while relayer gas is replenished. Please select Base, Polygon, Solana, BSC, or Ethereum."
    );
    err.code = "CHAIN_TEMPORARILY_DISABLED";
    err.statusCode = 503;
    throw err;
  }

  // Validate and normalize swap amount (handles atomic units or human decimals)
  const normalizedAmount = normalizeAndValidateSwapAmount(amount, originAssetId);

  // Fee split is resolved per ORIGIN chain
  const originSymbol = getOriginTokenMeta(originAssetId)?.symbol || fromAsset;
  const hasPartnerAttribution = Boolean(
    params.apiKeyId || (params.source === "api" && (params.partnerUserId || feeRecipient))
  );
  const feeSplit = calculateFeeSplit(totalFeeBps, feeRecipient, resolvedOriginChain, originSymbol, hasPartnerAttribution);

  // Compute upfront fee deduction (single source of truth)
  const originPriceUsd = !feeSplit.isDirectRoute
    ? await getLiveTokenPriceUsd(originSymbol).catch(() => 0)
    : 0;
  const fees = computeUpfrontFees(BigInt(normalizedAmount), feeSplit, originAssetId, originPriceUsd);
  const netSwapAmount = fees.netSwapAmount.toString();
  const feeAmount = fees.totalFee.toString();

  const effectiveRefundTo = resolveRefundAddress(originAssetId, params.refundTo, recipient, { isDryRun: false });
  const deadline = getQuoteDeadline(resolvedOriginChain);
  const clampedSlippage = Math.max(10, Math.min(500, slippageBps || 100));

  // Attempt internal liquidity pool fulfillment first; automatically fall back to Solver if ineligible
  const callerKey = params.callerId ? String(params.callerId).slice(0, 64) : undefined;
  const unpaidPoolCount = callerKey
    ? await countActiveUnpaidPoolOrdersForCaller(callerKey).catch(() => 0)
    : 0;
  if (unpaidPoolCount < 2 && !feeSplit.isDirectRoute && isProxySupportedChain(resolvedOriginChain, originSymbol)) {
    try {
      const internalQuote = await quoteInternalLiquiditySwap({
        originAssetId,
        destinationAssetId,
        originChain: resolvedOriginChain,
        destinationChain: resolvedDestChain,
        totalAmountIn: normalizedAmount,
        netSwapAmount,
        zkpayFeeAtomic: fees.zkpayFee.toString(),
        slippageBps: clampedSlippage,
      });

      if (
        internalQuote.eligible &&
        internalQuote.amountOutAtomic &&
        internalQuote.amountOutFormatted &&
        internalQuote.minAmountOutFormatted
      ) {
        const proxyWallet = generateProxyDepositWallet(resolvedOriginChain);
        const finalDepositAddress = proxyWallet.depositAddress;
        const finalDepositAmount = formatHumanAmount(normalizedAmount, originAssetId);
        const swapId = `swp_${Date.now()}_${crypto.randomBytes(6).toString("hex")}`;
        const poolDeadlineIso = new Date(Date.now() + 20 * 60_000).toISOString();

        const proxyOrder: ProxySwapOrder = {
          swapId,
          proxyDepositAddress: finalDepositAddress,
          encryptedPrivateKey: proxyWallet.encryptedPrivateKey,
          chain: normalizeChain(resolvedOriginChain) || resolvedOriginChain,
          originAssetId,
          destinationAssetId,
          fromAsset: getOriginTokenMeta(originAssetId)?.symbol || fromAsset,
          toAsset: internalQuote.destDef?.symbol || params.toAsset || "USDC",
          destinationChain: resolvedDestChain,
          recipient: recipient.trim(),
          refundTo: effectiveRefundTo,
          totalAmountIn: normalizedAmount,
          totalAmountFormatted: finalDepositAmount,
          netSwapAmount,
          feeAmount,
          gasBufferAmount: "0",
          solverDepositAddress: "",
          treasuryAddress: feeSplit.treasuryAddress,
          partnerFeeRecipient: fees.partnerFee > 0n ? feeSplit.partnerFeeRecipient : null,
          zkpayFeeBps: feeSplit.zkpayFeeBps,
          partnerFeeBps: fees.partnerFee > 0n ? feeSplit.partnerFeeBps : 0,
          fixedFeeAmount: fees.fixedFee.toString(),
          zkpayFeeAmount: fees.zkpayFee.toString(),
          partnerFeeAmount: fees.partnerFee.toString(),
          fulfillmentMode: "INTERNAL_POOL",
          expectedAmountOut: internalQuote.amountOutAtomic,
          expectedAmountOutFormatted: internalQuote.amountOutFormatted,
          status: "PENDING_DEPOSIT",
          createdAt: Date.now(),
          expiresAt: Date.now() + 20 * 60_000,
          apiKeyId: params.apiKeyId || undefined,
          partnerUserId: params.partnerUserId || undefined,
          source: params.source || (params.apiKeyId ? "api" : "app"),
          ...(callerKey ? { creatorKey: callerKey } : {}),
          swapType: "FLEX_INPUT",
          ...(params.paylinkId
            ? { paylinkId: params.paylinkId, paylinkSlug: params.paylinkSlug || undefined }
            : {}),
        };

        await saveProxySwapOrder(proxyOrder);
        wakeProxySweeperDaemon();

        const executionPlan: ExecutionPlan = {
          isDirectRoute: feeSplit.isDirectRoute,
          type: "UPFRONT_FEE_SPLIT",
          totalAmountIn: amount.trim(),
          netSwapAmount,
          feeAmount,
          feeAsset: originAssetId,
          treasuryAddress: feeSplit.treasuryAddress || null,
          partnerFeeRecipient: feeSplit.partnerFeeRecipient || null,
          depositAddress: finalDepositAddress,
          transfers: [
            {
              purpose: "PLATFORM_FEE",
              recipient: feeSplit.treasuryAddress,
              amount: feeAmount,
            },
            {
              purpose: "SWAP_DEPOSIT",
              recipient: finalDepositAddress,
              amount: netSwapAmount,
            },
          ],
        };

        return {
          swapId,
          swapType: "FLEX_INPUT",
          status: "PENDING_DEPOSIT",
          deposit: {
            address: finalDepositAddress,
            memo: null,
            amount: finalDepositAmount,
            swapType: "FLEX_INPUT",
            deadline: poolDeadlineIso,
          },
          settlement: {
            recipient: recipient.trim(),
            destinationAsset: destinationAssetId,
            estimatedAmountOut: internalQuote.amountOutFormatted,
            minAmountOut: internalQuote.minAmountOutFormatted,
            timeEstimateSeconds: internalQuote.timeEstimateSeconds || 30,
          },
          executionPlan,
          feeSplit: {
            isDirectRoute: feeSplit.isDirectRoute,
            totalCustomFeeBps: feeSplit.totalCustomFeeBps,
            feeAmount,
            fixedFeeAmount: fees.fixedFee.toString(),
            zkpayFeeAmount: fees.zkpayFee.toString(),
            partnerFeeAmount: fees.partnerFee.toString(),
            zkpayFeeBps: feeSplit.zkpayFeeBps,
            partnerFeeBps: feeSplit.partnerFeeBps,
            partnerFeeRecipient: feeSplit.partnerFeeRecipient,
            networkProtocolFeeBps: feeSplit.networkProtocolFeeBps,
            totalDeductionsBps: feeSplit.totalDeductionsBps,
            treasuryAddress: feeSplit.treasuryAddress,
            feeSettlementNote: feeSplit.feeSettlementNote,
          },
        };
      }
    } catch (poolCreateErr) {
      console.warn("[SwapRouter] Liquidity pool create fallback to Solver:", poolCreateErr);
    }
  }

  const payload = {
    dry: false, // Wet run: returns deposit address
    swapType: "FLEX_INPUT",
    slippageTolerance: clampedSlippage,
    originAsset: toUpstreamAssetId(originAssetId),
    depositType: "ORIGIN_CHAIN",
    destinationAsset: toUpstreamAssetId(destinationAssetId),
    recipientType: "DESTINATION_CHAIN",
    amount: fees.solverQuoteAmount.toString(), // Wet run quoted with 3.5% buffer so shortfalls/miner fees never trigger INCOMPLETE_DEPOSIT
    recipient: recipient.trim(),
    refundTo: effectiveRefundTo,
    refundType: "ORIGIN_CHAIN",
    deadline,
    appFees: [],
  };

  const data = await fetchSolverApi(`${ONECLICK_API}/quote`, {
    method: "POST",
    headers: buildSolverHeaders(),
    body: JSON.stringify(payload),
  });

  if (!data.quote || !data.quote.depositAddress) {
    const err: any = new Error(data.message || "Failed to create swap order or generate deposit address.");
    err.code = "DEPOSIT_ADDRESS_FAILED";
    err.statusCode = 502;
    throw err;
  }

  const quote = data.quote;
  const resolvedSwapId = data.correlationId || `swp_${Date.now()}_${crypto.randomBytes(6).toString("hex")}`;
  const solverFeeDest = !feeSplit.isDirectRoute
    ? await resolveSolverFeeDestination(originAssetId, resolvedOriginChain)
    : null;
  const effectiveTreasuryAddr = solverFeeDest?.address || feeSplit.treasuryAddress;
  const effectiveFeeDestination: "TREASURY" | "POOL" = solverFeeDest?.mode || "TREASURY";

  // Single-transfer Proxy System:
  // For Tier 2 (L2s: Base, Arbitrum, Polygon, BSC) and Tier 3 (Solana):
  // Generate an ephemeral single-use proxy deposit address so the user sends 100% in a single transaction.
  let finalDepositAddress = quote.depositAddress;
  let finalDepositAmount = quote.amountInFormatted || netSwapAmount;

  let proxySaved = false;
  if (!feeSplit.isDirectRoute && isProxySupportedChain(resolvedOriginChain, originSymbol)) {
    try {
      const proxyWallet = generateProxyDepositWallet(resolvedOriginChain);
      finalDepositAddress = proxyWallet.depositAddress;
      finalDepositAmount = formatHumanAmount(normalizedAmount, originAssetId);

      const proxyOrder: ProxySwapOrder = {
        swapId: resolvedSwapId,
        proxyDepositAddress: proxyWallet.depositAddress,
        encryptedPrivateKey: proxyWallet.encryptedPrivateKey,
        chain: normalizeChain(resolvedOriginChain) || resolvedOriginChain,
        originAssetId,
        // Store the resolved symbol (forwarder relies on it), not the raw user input
        fromAsset: getOriginTokenMeta(originAssetId)?.symbol || fromAsset,
        toAsset: params.toAsset || "USDC",
        destinationChain: resolvedDestChain,
        recipient: recipient.trim(),
        refundTo: effectiveRefundTo,
        totalAmountIn: normalizedAmount,
        totalAmountFormatted: finalDepositAmount,
        netSwapAmount,
        feeAmount,
        gasBufferAmount: "0",
        solverDepositAddress: quote.depositAddress,
        solverQuoteAmount: fees.solverQuoteAmount.toString(),
        treasuryAddress: effectiveTreasuryAddr,
        feeDestination: effectiveFeeDestination,
        partnerFeeRecipient: fees.partnerFee > 0n ? feeSplit.partnerFeeRecipient : null,
        zkpayFeeBps: feeSplit.zkpayFeeBps,
        partnerFeeBps: fees.partnerFee > 0n ? feeSplit.partnerFeeBps : 0,
        fixedFeeAmount: fees.fixedFee.toString(),
        zkpayFeeAmount: fees.zkpayFee.toString(),
        partnerFeeAmount: fees.partnerFee.toString(),
        status: "PENDING_DEPOSIT",
        createdAt: Date.now(),
        expiresAt: new Date(quote.deadline || deadline).getTime(),
        apiKeyId: params.apiKeyId || undefined,
        partnerUserId: params.partnerUserId || undefined,
        source: params.source || (params.apiKeyId ? "api" : "app"),
        swapType: "FLEX_INPUT",
        ...(params.paylinkId
          ? { paylinkId: params.paylinkId, paylinkSlug: params.paylinkSlug || undefined }
          : {}),
      };

      await saveProxySwapOrder(proxyOrder);
      wakeProxySweeperDaemon();
      proxySaved = true;
      console.log(`[SwapRouter] Proxy single-transfer order initialized: ${proxyOrder.swapId} -> ${proxyOrder.proxyDepositAddress}`);
    } catch (proxyErr) {
      console.warn("[SwapRouter] Proxy wallet generation warning, fallback to direct solver:", proxyErr);
      finalDepositAddress = quote.depositAddress;
    }
  }

  // If proxy wasn't used or failed, persist as direct swap for partner tracking & audit ledger
  if (!proxySaved) {
    try {
      await saveDirectSwapOrder({
        swapId: resolvedSwapId,
        depositAddress: quote.depositAddress,
        originAssetId,
        fromAsset: getOriginTokenMeta(originAssetId)?.symbol || fromAsset,
        toAsset: params.toAsset || "USDC",
        originChain: normalizeChain(resolvedOriginChain) || resolvedOriginChain,
        destinationChain: resolvedDestChain,
        recipient: recipient.trim(),
        refundTo: effectiveRefundTo,
        totalAmountIn: normalizedAmount,
        totalAmountFormatted: formatHumanAmount(normalizedAmount, originAssetId),
        estimatedAmountOut: quote.amountOutFormatted || quote.amountOut,
        lastKnownStatus: "PENDING_DEPOSIT",
        createdAt: Date.now(),
        expiresAt: new Date(quote.deadline || deadline).getTime(),
        apiKeyId: params.apiKeyId || undefined,
        partnerUserId: params.partnerUserId || undefined,
        source: params.source || (params.apiKeyId ? "api" : "app"),
        swapType: "FLEX_INPUT",
        ...(params.paylinkId
          ? { paylinkId: params.paylinkId, paylinkSlug: params.paylinkSlug || undefined }
          : {}),
      });
      console.log(`[SwapRouter] Direct swap order recorded: ${data.correlationId || "direct"}`);
    } catch (directErr) {
      console.warn("[SwapRouter] Failed to record direct swap order:", directErr);
    }
  }

  const executionPlan: ExecutionPlan = {
    isDirectRoute: feeSplit.isDirectRoute,
    type: feeSplit.isDirectRoute ? "DIRECT_DEPOSIT" : "UPFRONT_FEE_SPLIT",
    totalAmountIn: amount.trim(),
    netSwapAmount,
    feeAmount,
    feeAsset: originAssetId,
    treasuryAddress: effectiveTreasuryAddr || null,
    partnerFeeRecipient: feeSplit.partnerFeeRecipient || null,
    depositAddress: finalDepositAddress,
    transfers: feeSplit.isDirectRoute
      ? [
          {
            purpose: "SWAP_DEPOSIT",
            recipient: quote.depositAddress,
            amount: amount.trim(),
          },
        ]
      : [
          {
            purpose: "PLATFORM_FEE",
            recipient: effectiveTreasuryAddr,
            amount: feeAmount,
          },
          {
            purpose: "SWAP_DEPOSIT",
            recipient: quote.depositAddress,
            amount: netSwapAmount,
          },
        ],
  };

  return {
    swapId: resolvedSwapId,
    swapType: "FLEX_INPUT",
    status: "PENDING_DEPOSIT",
    deposit: {
      address: finalDepositAddress,
      memo: quote.depositMemo || null,
      amount: finalDepositAmount,
      swapType: "FLEX_INPUT",
      deadline: quote.deadline || deadline,
    },
    settlement: {
      recipient: recipient.trim(),
      destinationAsset: destinationAssetId,
      estimatedAmountOut: quote.amountOutFormatted || quote.amountOut,
      minAmountOut: quote.minAmountOutFormatted || quote.minAmountOut,
      timeEstimateSeconds: quote.timeEstimate || 60,
    },
    executionPlan,
    feeSplit: {
      isDirectRoute: feeSplit.isDirectRoute,
      totalCustomFeeBps: feeSplit.totalCustomFeeBps,
      feeAmount,
      fixedFeeAmount: fees.fixedFee.toString(),
      zkpayFeeAmount: fees.zkpayFee.toString(),
      partnerFeeAmount: fees.partnerFee.toString(),
      zkpayFeeBps: feeSplit.zkpayFeeBps,
      partnerFeeBps: feeSplit.partnerFeeBps,
      partnerFeeRecipient: feeSplit.partnerFeeRecipient,
      networkProtocolFeeBps: feeSplit.networkProtocolFeeBps,
      totalDeductionsBps: feeSplit.totalDeductionsBps,
      treasuryAddress: effectiveTreasuryAddr,
      feeSettlementNote: feeSplit.feeSettlementNote,
    },
  };
}

function formatHumanAmount(atomicStr: string, assetId: string): string {
  const pubId = toPublicAssetId(assetId);
  const token = SWAP_ALLOWED_TOKENS.find((t) => t.assetId === pubId);
  const decimals = token?.decimals ?? 18;
  const rawNum = Number(BigInt(atomicStr)) / Math.pow(10, decimals);
  return rawNum.toFixed(Math.min(6, decimals)).replace(/\.?0+$/, "");
}

export function mapSolverStatus(rawStatus: string): string {
  switch (rawStatus) {
    case "PENDING_DEPOSIT":
    case "KNOWN_DEPOSIT_TX":
      return "pending";
    case "PROCESSING":
      return "processing";
    case "SUCCESS":
      return "settled";
    case "FAILED":
      return "failed";
    case "REFUNDED":
      return "refunded";
    case "INCOMPLETE_DEPOSIT":
      return "expired";
    default:
      return rawStatus?.toLowerCase() || "unknown";
  }
}

/**
 * Polls real-time swap status by deposit address.
 * Automatically checks proxy deposit balance, triggers auto-forwarding,
 * and tracks upstream solver settlement.
 */
export async function getSwapStatus(depositAddress: string) {
  const cleanAddr = depositAddress.trim();

  // 1. Check if this is an ephemeral single-use proxy deposit address
  const proxyOrder = await getProxyOrderByAddress(cleanAddr);

  if (proxyOrder) {
    let currentOrder = proxyOrder;

    // Internal Liquidity Pool order path (zero external Solver call)
    if (proxyOrder.fulfillmentMode === "INTERNAL_POOL") {
      if (
        proxyOrder.status === "PENDING_DEPOSIT" ||
        proxyOrder.status === "DETECTED" ||
        (proxyOrder.status === "PAYING_OUT" && Boolean(proxyOrder.destinationTxHash)) ||
        (proxyOrder.status === "SETTLED" && proxyOrder.sweepStatus === "PENDING_SWEEP") ||
        (Boolean(proxyOrder.destinationTxHash) &&
          !proxyOrder.refundTxHash &&
          (proxyOrder.status !== "SETTLED" || Boolean(proxyOrder.error)))
      ) {
        try {
          currentOrder = await processInternalLiquidityOrder(proxyOrder);
        } catch (poolStatusErr) {
          console.warn("[SwapRouter] Liquidity pool status check warning:", poolStatusErr);
        }
      }

      if (currentOrder.status === "SETTLED" && currentOrder.paylinkId) {
        import("./paylinkStore")
          .then((m) =>
            m.markPaylinkPaidIfSingleUse(currentOrder.paylinkId!, {
              swapId: currentOrder.swapId,
              txHash: currentOrder.destinationTxHash || currentOrder.forwardTxHash,
              explorerUrl: currentOrder.destinationExplorerUrl,
              fromAsset: currentOrder.fromAsset,
              fromChain: currentOrder.chain,
              amountIn: currentOrder.totalAmountFormatted,
              amountOut: currentOrder.settledAmountFormatted || currentOrder.expectedAmountOutFormatted,
              mode: "SWAP",
            })
          )
          .catch(() => {});
      } else if (
        currentOrder.paylinkId &&
        (currentOrder.status === "DETECTED" || currentOrder.status === "PAYING_OUT")
      ) {
        import("./paylinkStore")
          .then((m) => m.markPaylinkProcessing(currentOrder.paylinkId!, currentOrder.swapId))
          .catch(() => {});
      }

      const mappedPoolStatus =
        currentOrder.status === "PENDING_DEPOSIT"
          ? "pending"
          : currentOrder.status === "SETTLED"
          ? "settled"
          : currentOrder.status === "REFUNDED" || currentOrder.status === "RECOVERED"
          ? "refunded"
          : currentOrder.status === "FAILED" || currentOrder.status === "NEEDS_MANUAL_REVIEW"
          ? "failed"
          : currentOrder.status === "EXPIRED"
          ? currentOrder.error?.toLowerCase().includes("refund")
            ? "refunded"
            : "expired"
          : "processing";

      return {
        status: mappedPoolStatus,
        rawStatus: currentOrder.status,
        depositAddress: currentOrder.proxyDepositAddress,
        solverDepositAddress: currentOrder.solverDepositAddress || "",
        depositedAmount: currentOrder.totalAmountFormatted,
        settledAmount:
          currentOrder.settledAmountFormatted ||
          (currentOrder.status === "SETTLED" ? currentOrder.expectedAmountOutFormatted || null : null),
        destinationTxHash: currentOrder.destinationTxHash || null,
        destinationExplorerUrl: currentOrder.destinationExplorerUrl || null,
        originTxHash: currentOrder.depositTxHash || currentOrder.sweepTxHash || null,
        splitFeeTxHash: currentOrder.feeTxHash || null,
        forwardTxHash: currentOrder.forwardTxHash || currentOrder.sweepTxHash || null,
        feeNote: currentOrder.feeNote || null,
        error: currentOrder.error || null,
        updatedAt: new Date().toISOString(),
      };
    }

    // If pending, detected (awaiting finality/conf), or forwarding, trigger active balance check & auto-forward
    if (
      proxyOrder.status === "PENDING_DEPOSIT" ||
      proxyOrder.status === "DETECTED" ||
      proxyOrder.status === "FORWARDING"
    ) {
      try {
        currentOrder = await checkAndForwardProxyDeposit(proxyOrder);
      } catch (err) {
        console.warn("[SwapRouter] Auto-forward check warning:", err);
      }
    }

    // Query Near Intents with solverDepositAddress (also reconciles orders where solver already settled)
    if (currentOrder.solverDepositAddress) {
      try {
        const solverStatus = await fetchNearIntentsStatus(currentOrder.solverDepositAddress);
        const isSolverActiveOrDone =
          solverStatus.status === "settled" ||
          solverStatus.status === "processing" ||
          solverStatus.status === "refunded" ||
          solverStatus.rawStatus === "KNOWN_DEPOSIT_TX";

        if (solverStatus.status === "settled" && currentOrder.status !== "SETTLED") {
          currentOrder =
            (await updateProxySwapOrder(currentOrder.swapId, {
              status: "SETTLED",
              ...(solverStatus.originTxHash && !currentOrder.forwardTxHash
                ? { forwardTxHash: solverStatus.originTxHash }
                : {}),
              ...(solverStatus.destinationTxHash
                ? { destinationTxHash: solverStatus.destinationTxHash }
                : {}),
              ...(solverStatus.destinationExplorerUrl
                ? { destinationExplorerUrl: solverStatus.destinationExplorerUrl }
                : {}),
              ...(solverStatus.settledAmount
                ? { settledAmountFormatted: String(solverStatus.settledAmount) }
                : {}),
            })) || currentOrder;

          // Accrue fee to partner off-chain strictly upon settlement!
          creditPartnerFeeOnSettlement(currentOrder).catch((e) =>
            console.warn("[SwapRouter] Partner fee settlement credit error:", e)
          );
          notifyProxySwapSettledToDiscord(currentOrder).catch(() => {});
          if (currentOrder.paylinkId) {
            import("./paylinkStore")
              .then((m) =>
                m.markPaylinkPaidIfSingleUse(currentOrder.paylinkId!, {
                  swapId: currentOrder.swapId,
                  txHash: solverStatus.destinationTxHash || currentOrder.forwardTxHash || solverStatus.originTxHash || undefined,
                  explorerUrl: solverStatus.destinationExplorerUrl || undefined,
                  fromAsset: currentOrder.fromAsset,
                  fromChain: currentOrder.chain,
                  amountIn: currentOrder.totalAmountFormatted,
                  amountOut: solverStatus.settledAmount || currentOrder.expectedAmountOutFormatted,
                  mode: "SWAP",
                })
              )
              .catch(() => {});
          }
        } else if (solverStatus.status === "settled" && !currentOrder.feeCredited) {
          creditPartnerFeeOnSettlement(currentOrder).catch((e) =>
            console.warn("[SwapRouter] Partner fee settlement credit retry error:", e)
          );
        } else if (
          solverStatus.status === "refunded" &&
          currentOrder.status !== "REFUNDED"
        ) {
          currentOrder =
            (await updateProxySwapOrder(currentOrder.swapId, {
              status: "REFUNDED",
            })) || currentOrder;
          if (currentOrder.paylinkId) {
            import("./paylinkStore")
              .then((m) => m.unlockPaylinkIfFailed(currentOrder.paylinkId!, currentOrder.swapId))
              .catch(() => {});
          }
        } else if (
          solverStatus.status === "failed" &&
          currentOrder.status !== "FAILED" &&
          currentOrder.status !== "REFUNDED"
        ) {
          currentOrder =
            (await updateProxySwapOrder(currentOrder.swapId, {
              status: "FAILED",
            })) || currentOrder;
          if (currentOrder.paylinkId) {
            import("./paylinkStore")
              .then((m) => m.unlockPaylinkIfFailed(currentOrder.paylinkId!, currentOrder.swapId))
              .catch(() => {});
          }
        } else if (
          isSolverActiveOrDone &&
          (currentOrder.status === "PENDING_DEPOSIT" ||
            currentOrder.status === "DETECTED" ||
            currentOrder.status === "FORWARDING")
        ) {
          currentOrder =
            (await updateProxySwapOrder(currentOrder.swapId, {
              status: "FORWARDED",
              ...(solverStatus.originTxHash ? { forwardTxHash: solverStatus.originTxHash } : {}),
            })) || currentOrder;
          if (currentOrder.paylinkId) {
            import("./paylinkStore")
              .then((m) => m.markPaylinkProcessing(currentOrder.paylinkId!, currentOrder.swapId))
              .catch(() => {});
          }
        } else if (currentOrder.paylinkId && isSolverActiveOrDone && solverStatus.status !== "settled") {
          import("./paylinkStore")
            .then((m) => m.markPaylinkProcessing(currentOrder.paylinkId!, currentOrder.swapId))
            .catch(() => {});
        }

        if (
          currentOrder.status === "FORWARDED" ||
          currentOrder.status === "SETTLED" ||
          currentOrder.status === "REFUNDED" ||
          isSolverActiveOrDone
        ) {
          return {
            ...solverStatus,
            depositAddress: currentOrder.proxyDepositAddress,
            proxyDepositAddress: currentOrder.proxyDepositAddress,
            solverDepositAddress: currentOrder.solverDepositAddress,
            splitFeeTxHash: currentOrder.feeTxHash || null,
            forwardTxHash: currentOrder.forwardTxHash || solverStatus.originTxHash || null,
            feeNote: currentOrder.feeNote || null,
            status: solverStatus.status === "pending" ? "processing" : solverStatus.status,
          };
        }
      } catch (solverErr) {
        console.warn("[SwapRouter] Solver status query warning:", solverErr);
      }
    }

    const mappedOrderStatus =
      currentOrder.status === "PENDING_DEPOSIT"
        ? "pending"
        : currentOrder.status === "SETTLED"
        ? "settled"
        : currentOrder.status === "REFUNDED" || currentOrder.status === "RECOVERED"
        ? "refunded"
        : currentOrder.status === "FAILED" || currentOrder.status === "NEEDS_MANUAL_REVIEW"
        ? "failed"
        : currentOrder.status === "EXPIRED"
        ? currentOrder.error?.toLowerCase().includes("refund")
          ? "refunded"
          : "expired"
        : "processing";

    return {
      status: mappedOrderStatus,
      rawStatus: currentOrder.status,
      depositAddress: currentOrder.proxyDepositAddress,
      solverDepositAddress: currentOrder.solverDepositAddress,
      depositedAmount: currentOrder.totalAmountFormatted,
      settledAmount: null,
      destinationTxHash: null,
      destinationExplorerUrl: null,
      originTxHash: currentOrder.depositTxHash || null,
      splitFeeTxHash: currentOrder.feeTxHash || null,
      forwardTxHash: currentOrder.forwardTxHash || null,
      feeNote: currentOrder.feeNote || null,
      error: currentOrder.error || null,
      updatedAt: new Date().toISOString(),
    };
  }

  // 2. Direct route query (Tier 1 ETH/BTC or legacy)
  const directStatus = await fetchNearIntentsStatus(cleanAddr);
  const upperMapped =
    directStatus.status === "settled"
      ? "SETTLED"
      : directStatus.status === "refunded"
      ? "REFUNDED"
      : directStatus.status === "failed"
      ? "FAILED"
      : directStatus.status === "expired"
      ? "EXPIRED"
      : null;
  if (upperMapped) {
    getDirectSwapByDepositAddress(cleanAddr)
      .then(async (directOrder) => {
        if (!directOrder) return;
        if (directOrder.lastKnownStatus !== upperMapped) {
          await updateDirectSwapStatus(directOrder.swapId, upperMapped);
        }
        if (upperMapped === "SETTLED") {
          notifyDirectSwapSettledToDiscord(directOrder, {
            settledAmount: directStatus.settledAmount,
            destinationTxHash: directStatus.destinationTxHash,
            destinationExplorerUrl: directStatus.destinationExplorerUrl,
          }).catch(() => {});
        }
        if (upperMapped === "SETTLED" && directOrder.paylinkId) {
          const m = await import("./paylinkStore");
          await m.markPaylinkPaidIfSingleUse(directOrder.paylinkId, {
            swapId: directOrder.swapId,
            txHash: directStatus.destinationTxHash || directStatus.originTxHash || undefined,
            explorerUrl: directStatus.destinationExplorerUrl || undefined,
            fromAsset: directOrder.fromAsset,
            fromChain: directOrder.originChain,
            amountIn: directOrder.totalAmountFormatted,
            amountOut: directStatus.settledAmount || directOrder.estimatedAmountOut,
            mode: "SWAP",
          });
        } else if (
          (directStatus.status === "processing" || directStatus.rawStatus === "KNOWN_DEPOSIT_TX") &&
          directOrder.paylinkId
        ) {
          const m = await import("./paylinkStore");
          await m.markPaylinkProcessing(directOrder.paylinkId, directOrder.swapId);
        } else if ((upperMapped === "REFUNDED" || upperMapped === "FAILED") && directOrder.paylinkId) {
          const m = await import("./paylinkStore");
          await m.unlockPaylinkIfFailed(directOrder.paylinkId, directOrder.swapId);
        }
      })
      .catch(() => {});
  }
  return directStatus;
}

async function fetchNearIntentsStatus(depositAddress: string) {
  const url = new URL(`${ONECLICK_API}/status`);
  url.searchParams.set("depositAddress", depositAddress.trim());

  const data = await fetchSolverApi(url.toString(), {
    method: "GET",
    headers: buildSolverHeaders(),
  });

  const swapDetails = data.swapDetails || {};
  const rawDestHash = swapDetails.destinationChainTxHashes?.[0]?.hash;
  const rawDestExplorer = swapDetails.destinationChainTxHashes?.[0]?.explorerUrl;
  const rawOriginHash = swapDetails.originChainTxHashes?.[0]?.hash;

  const safeDestHash =
    typeof rawDestHash === "string" && /^[a-zA-Z0-9x_-]{8,128}$/.test(rawDestHash)
      ? rawDestHash
      : null;
  const safeExplorerUrl = sanitizeExplorerUrl(rawDestExplorer);
  const safeOriginHash =
    typeof rawOriginHash === "string" && /^[a-zA-Z0-9x_-]{8,128}$/.test(rawOriginHash)
      ? rawOriginHash
      : null;

  return {
    status: mapSolverStatus(data.status),
    rawStatus: data.status,
    depositedAmount: swapDetails.depositedAmountFormatted || null,
    settledAmount: swapDetails.amountOutFormatted || null,
    destinationTxHash: safeDestHash,
    destinationExplorerUrl: safeExplorerUrl,
    originTxHash: safeOriginHash,
    updatedAt: new Date().toISOString(),
  };
}
