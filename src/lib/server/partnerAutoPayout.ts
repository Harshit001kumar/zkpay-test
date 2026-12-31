import { formatUnits } from "viem";
import { getMongoDb } from "./mongodb";
import { getFreshTokenPriceUsd } from "./priceService";
import {
  POOL_SUPPORTED_ASSETS,
  type PoolAssetDefinition,
  recordLiquidityTransfer,
} from "./liquidityConfig";
import {
  getLiquidityBalances,
  sendFromLiquidityWallet,
} from "./liquidityWallets";
import { LTC_DUST_THRESHOLD_SATOSHIS } from "./ltcClient";
import { getConfiguredDiscordWebhookUrl } from "./discordNotifier";
import { buildOneClickHeaders } from "./rpcConfig";
import { toUpstreamAssetId } from "./upstreamAssets";
import {
  type PartnerPayoutRequest,
  claimPendingPayoutForAutoExecution,
  recordPayoutSwapIntent,
  recordPayoutBroadcast,
  releaseProcessingPayoutToPending,
  completeAdminPayout,
  listProcessingAutoPayouts,
} from "./partnerBalanceStore";

const ONECLICK_API = "https://1click.chaindefuser.com/v0";
const CONFIG_DOC_ID = "auto_partner_payout_config";
const MAX_SLIPPAGE_LOSS_FACTOR = 0.96; // Require >= 96% of target USD on cross-asset swap fallback

// Strictly ONLY SOL and USDT (Polygon) auto-withdraw; LTC and USDC (Base) stay manual!
export const ALLOWED_AUTO_PAYOUT_OPTIONS = new Set<string>(["sol", "usdt-polygon"]);

const OPTION_TO_ASSET_KEY: Record<string, PoolAssetDefinition["assetKey"]> = {
  sol: "sol:SOL",
  "usdt-polygon": "polygon:USDT",
};

const ASSET_KEY_TO_PUBLIC_ID: Record<PoolAssetDefinition["assetKey"], string> = {
  "sol:SOL": "zkp:sol:SOL",
  "polygon:USDT": "zkp:polygon:USDT",
  "ltc:LTC": "zkp:ltc:LTC",
};

export interface AutoPayoutConfig {
  enabled: boolean;
  maxSingleUsd: number;
  maxDailyGlobalUsd: number;
  perPartnerCooldownMs: number;
  updatedAt?: number;
}

export interface AutoPayoutResult {
  processed: boolean;
  mode: "DIRECT" | "CROSS_ASSET_SWAP" | "MANUAL";
  ticket: PartnerPayoutRequest;
  message: string;
}

export function getDefaultAutoPayoutConfig(): AutoPayoutConfig {
  const envEnabled = process.env.AUTO_PARTNER_PAYOUT_ENABLED;
  return {
    enabled: envEnabled !== "0" && envEnabled !== "false",
    maxSingleUsd: Number(process.env.AUTO_PARTNER_PAYOUT_MAX_SINGLE_USD || 25),
    maxDailyGlobalUsd: Number(process.env.AUTO_PARTNER_PAYOUT_MAX_DAILY_USD || 100),
    perPartnerCooldownMs: Number(process.env.AUTO_PARTNER_PAYOUT_COOLDOWN_MS || 3_600_000),
  };
}

export async function getAutoPayoutConfig(): Promise<AutoPayoutConfig> {
  const defaults = getDefaultAutoPayoutConfig();
  try {
    const db = await getMongoDb();
    if (db) {
      const doc = await db
        .collection("partner_payout_config")
        .findOne({ _id: CONFIG_DOC_ID } as any);
      if (doc) {
        return {
          enabled: typeof doc.enabled === "boolean" ? doc.enabled : defaults.enabled,
          maxSingleUsd:
            typeof doc.maxSingleUsd === "number" && doc.maxSingleUsd >= 0
              ? doc.maxSingleUsd
              : defaults.maxSingleUsd,
          maxDailyGlobalUsd:
            typeof doc.maxDailyGlobalUsd === "number" && doc.maxDailyGlobalUsd >= 0
              ? doc.maxDailyGlobalUsd
              : defaults.maxDailyGlobalUsd,
          perPartnerCooldownMs:
            typeof doc.perPartnerCooldownMs === "number" && doc.perPartnerCooldownMs >= 0
              ? doc.perPartnerCooldownMs
              : defaults.perPartnerCooldownMs,
          updatedAt: Number(doc.updatedAt || 0),
        };
      }
    }
  } catch {
    // Fallback to env defaults
  }
  return defaults;
}

export async function updateAutoPayoutConfig(
  patch: Partial<AutoPayoutConfig>
): Promise<AutoPayoutConfig> {
  const current = await getAutoPayoutConfig();
  const next: AutoPayoutConfig = {
    enabled: typeof patch.enabled === "boolean" ? patch.enabled : current.enabled,
    maxSingleUsd:
      typeof patch.maxSingleUsd === "number" && Number.isFinite(patch.maxSingleUsd) && patch.maxSingleUsd >= 0
        ? Math.round(patch.maxSingleUsd * 100) / 100
        : current.maxSingleUsd,
    maxDailyGlobalUsd:
      typeof patch.maxDailyGlobalUsd === "number" && Number.isFinite(patch.maxDailyGlobalUsd) && patch.maxDailyGlobalUsd >= 0
        ? Math.round(patch.maxDailyGlobalUsd * 100) / 100
        : current.maxDailyGlobalUsd,
    perPartnerCooldownMs:
      typeof patch.perPartnerCooldownMs === "number" && Number.isFinite(patch.perPartnerCooldownMs) && patch.perPartnerCooldownMs >= 0
        ? Math.round(patch.perPartnerCooldownMs)
        : current.perPartnerCooldownMs,
    updatedAt: Date.now(),
  };

  const db = await getMongoDb();
  if (db) {
    await db
      .collection("partner_payout_config")
      .updateOne({ _id: CONFIG_DOC_ID } as any, { $set: next }, { upsert: true });
  }
  return next;
}

/**
 * Pure helper to convert USD payout amount into conservative atomic units (rounded down).
 */
export function computePayoutAtomicDown(
  amountUsd: number,
  decimals: number,
  priceUsd: number
): bigint {
  if (!Number.isFinite(amountUsd) || amountUsd <= 0) return 0n;
  if (!Number.isFinite(priceUsd) || priceUsd <= 0) return 0n;
  const amountTokens = amountUsd / priceUsd;
  if (!Number.isFinite(amountTokens) || amountTokens <= 0) return 0n;
  const scaled = Math.floor(amountTokens * 10 ** Math.min(decimals, 8));
  if (scaled <= 0) return 0n;
  const remPow = decimals > 8 ? BigInt(decimals - 8) : 0n;
  return BigInt(scaled) * 10n ** remPow;
}

async function getAutoPayoutSpend24h(): Promise<number> {
  try {
    const db = await getMongoDb();
    if (!db) return 0;
    const since = Date.now() - 24 * 60 * 60 * 1000;
    const docs = await db
      .collection("partner_payout_requests")
      .find(
        {
          autoPayout: true,
          status: { $in: ["COMPLETED", "PROCESSING"] },
          createdAt: { $gte: since },
        },
        { projection: { amountUsd: 1 } }
      )
      .toArray();
    return docs.reduce((sum: number, d: any) => sum + (Number(d.amountUsd) || 0), 0);
  } catch {
    return 0;
  }
}

async function sendDiscordPayoutNotice(title: string, description: string, color = 0x34d399) {
  const url = getConfiguredDiscordWebhookUrl();
  if (!url) return;
  try {
    await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        embeds: [{ title, description, color, timestamp: new Date().toISOString() }],
      }),
      signal: AbortSignal.timeout(4000),
    });
  } catch {
    // Non-fatal
  }
}

/**
 * Pure selector for choosing the best alternate liquidity wallet for cross-asset swap fallback.
 * Excludes targetAssetKey and requires excess available USD above minReserve to comfortably cover amountUsd.
 */
export function selectBestSwapSourceAsset(params: {
  targetAssetKey: PoolAssetDefinition["assetKey"];
  amountUsd: number;
  balances: Record<string, { configured?: boolean; paused?: boolean; gasHealthy?: boolean; availableUsd?: number; address?: string | null; priceUsd?: number }>;
}): PoolAssetDefinition["assetKey"] | null {
  const candidates: PoolAssetDefinition["assetKey"][] = [
    "polygon:USDT",
    "sol:SOL",
    "ltc:LTC",
  ];
  const requiredUsd = params.amountUsd * 1.03; // 3% buffer for quote spread/fees
  let bestKey: PoolAssetDefinition["assetKey"] | null = null;
  let bestAvail = 0;

  for (const key of candidates) {
    if (key === params.targetAssetKey) continue;
    const b = params.balances[key];
    if (!b || !b.configured || b.paused || !b.gasHealthy || !b.address) continue;
    const avail = Number(b.availableUsd || 0);
    if (avail >= requiredUsd && avail > bestAvail) {
      bestAvail = avail;
      bestKey = key;
    }
  }
  return bestKey;
}

async function createZeroFeePayoutSwapQuote(params: {
  sourceAssetKey: PoolAssetDefinition["assetKey"];
  targetAssetKey: PoolAssetDefinition["assetKey"];
  sourceAmountAtomic: bigint;
  recipientAddress: string;
  refundAddress: string;
  targetAmountUsd: number;
  targetPriceUsd: number;
}): Promise<{ depositAddress: string; expiresAt: number; estimatedOutUsd: number }> {
  const deadline = new Date(Date.now() + 30 * 60 * 1000).toISOString();
  const payload = {
    dry: false,
    swapType: "EXACT_INPUT",
    slippageTolerance: 150, // 1.5%
    originAsset: toUpstreamAssetId(ASSET_KEY_TO_PUBLIC_ID[params.sourceAssetKey]),
    depositType: "ORIGIN_CHAIN",
    destinationAsset: toUpstreamAssetId(ASSET_KEY_TO_PUBLIC_ID[params.targetAssetKey]),
    recipientType: "DESTINATION_CHAIN",
    amount: params.sourceAmountAtomic.toString(),
    recipient: params.recipientAddress.trim(),
    refundTo: params.refundAddress.trim(),
    refundType: "ORIGIN_CHAIN",
    deadline,
    appFees: [],
  };

  const res = await fetch(`${ONECLICK_API}/quote`, {
    method: "POST",
    headers: buildOneClickHeaders(true),
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.quote?.depositAddress) {
    throw new Error(data?.message || `Swap quote failed (HTTP ${res.status})`);
  }

  const targetDef = POOL_SUPPORTED_ASSETS[params.targetAssetKey];
  const outAtomic = BigInt(data.quote.amountOut || "0");
  const estimatedOutTokens = Number(formatUnits(outAtomic, targetDef.decimals));
  const estimatedOutUsd = estimatedOutTokens * params.targetPriceUsd;

  if (!Number.isFinite(estimatedOutUsd) || estimatedOutUsd < params.targetAmountUsd * MAX_SLIPPAGE_LOSS_FACTOR) {
    throw new Error(
      `Swap fallback rate too low (est $${estimatedOutUsd.toFixed(2)} vs $${params.targetAmountUsd.toFixed(2)}).`
    );
  }

  return {
    depositAddress: String(data.quote.depositAddress),
    expiresAt: new Date(data.quote.deadline || deadline).getTime(),
    estimatedOutUsd,
  };
}

/**
 * Attempts automatic fulfillment of a freshly created partner payout ticket.
 * Strictly enforces:
 * - Only SOL and USDT (Polygon) auto-withdraw (LTC & USDC Base stay manual).
 * - Direct liquidity wallet payout first; cross-asset swap fallback second; manual PENDING review third.
 * - Never reverts to PENDING after ANY transaction broadcast (zero double-pay risk).
 */
export async function tryAutoExecutePartnerPayout(
  ticket: PartnerPayoutRequest
): Promise<AutoPayoutResult> {
  // 1. Only SOL and USDT (Polygon) are eligible for automatic withdrawal
  if (!ALLOWED_AUTO_PAYOUT_OPTIONS.has(ticket.payoutOption)) {
    return {
      processed: false,
      mode: "MANUAL",
      ticket,
      message: `${ticket.targetAsset} (${ticket.targetChain}) withdrawals are processed manually by an admin.`,
    };
  }

  const config = await getAutoPayoutConfig();
  if (!config.enabled) {
    return {
      processed: false,
      mode: "MANUAL",
      ticket,
      message: "Automatic payouts are temporarily paused. Queued for manual review.",
    };
  }

  if (ticket.amountUsd > config.maxSingleUsd) {
    return {
      processed: false,
      mode: "MANUAL",
      ticket,
      message: `Amount exceeds auto-payout limit ($${config.maxSingleUsd.toFixed(2)}). Queued for manual review.`,
    };
  }

  const spent24h = await getAutoPayoutSpend24h();
  if (spent24h + ticket.amountUsd > config.maxDailyGlobalUsd) {
    return {
      processed: false,
      mode: "MANUAL",
      ticket,
      message: "Daily automatic payout limit reached. Queued for manual review.",
    };
  }

  // 2. Atomically claim ticket PENDING -> PROCESSING
  const claimed = await claimPendingPayoutForAutoExecution(ticket.id);
  if (!claimed) {
    return {
      processed: false,
      mode: "MANUAL",
      ticket,
      message: "Withdrawal is already being processed.",
    };
  }

  const targetAssetKey = OPTION_TO_ASSET_KEY[ticket.payoutOption];
  const targetDef = POOL_SUPPORTED_ASSETS[targetAssetKey];
  let didBroadcastAnyTx = false;

  try {
    const targetPrice =
      targetDef.symbol === "USDT" ? 1 : await getFreshTokenPriceUsd(targetDef.symbol);
    if (!targetPrice || targetPrice <= 0) {
      await releaseProcessingPayoutToPending(
        ticket.id,
        `Live ${targetDef.symbol} price unavailable; queued for manual review.`
      );
      return {
        processed: false,
        mode: "MANUAL",
        ticket: { ...claimed, status: "PENDING" },
        message: "Live price unavailable. Queued for manual review.",
      };
    }

    const directAmountAtomic = computePayoutAtomicDown(
      ticket.amountUsd,
      targetDef.decimals,
      targetPrice
    );
    if (directAmountAtomic <= 0n) {
      await releaseProcessingPayoutToPending(ticket.id, "Computed payout amount is zero.");
      return {
        processed: false,
        mode: "MANUAL",
        ticket: { ...claimed, status: "PENDING" },
        message: "Queued for manual review.",
      };
    }

    // ── ATTEMPT 1: Direct payout from selected liquidity hot wallet ──
    let directFailureReason = "";
    try {
      const sendRes = await sendFromLiquidityWallet({
        assetKey: targetAssetKey,
        toAddress: ticket.destinationAddress,
        amountAtomic: directAmountAtomic,
        enforceMinReserve: true,
        enforceConfirmedUnreserved: true,
        onBroadcast: async (txHash) => {
          didBroadcastAnyTx = true;
          await recordPayoutBroadcast(ticket.id, { kind: "DIRECT", txHash });
        },
      });

      const completed = await completeAdminPayout(ticket.id, sendRes.txHash, "AUTO_PAYOUT");
      await recordLiquidityTransfer({
        type: "ADMIN_WITHDRAW",
        assetKey: targetAssetKey,
        chain: targetDef.chain,
        symbol: targetDef.symbol,
        amountAtomic: directAmountAtomic.toString(),
        amountFormatted: Number(formatUnits(directAmountAtomic, targetDef.decimals)).toFixed(6).replace(/\.?0+$/, ""),
        amountUsd: ticket.amountUsd,
        txHash: sendRes.txHash,
        explorerUrl: sendRes.explorerUrl,
        fromAddress: sendRes.fromAddress,
        toAddress: ticket.destinationAddress,
        note: `Auto partner payout (${ticket.id})`,
      }).catch(() => {});

      sendDiscordPayoutNotice(
        `Partner Payout Sent · $${ticket.amountUsd.toFixed(2)}`,
        `**${targetDef.symbol} (${targetDef.chain})** sent automatically\n[View tx](${sendRes.explorerUrl})`
      ).catch(() => {});

      return {
        processed: true,
        mode: "DIRECT",
        ticket: completed,
        message: `Paid $${ticket.amountUsd.toFixed(2)} in ${targetDef.symbol} automatically!`,
      };
    } catch (directErr: any) {
      if (didBroadcastAnyTx) {
        // Point of no return: NEVER retry or revert after broadcast!
        return {
          processed: true,
          mode: "DIRECT",
          ticket: claimed,
          message: "Withdrawal broadcast and awaiting confirmation.",
        };
      }
      directFailureReason = String(directErr?.message || directErr);
      console.warn(
        `[PartnerAutoPayout] Direct ${targetAssetKey} unavailable for ${ticket.id}: ${directFailureReason}`
      );
    }

    // ── ATTEMPT 2: Cross-asset swap fallback from another funded liquidity wallet ──
    const balances = await getLiquidityBalances();
    const sourceAssetKey = selectBestSwapSourceAsset({
      targetAssetKey,
      amountUsd: ticket.amountUsd,
      balances,
    });

    if (!sourceAssetKey) {
      const note = `Insufficient pool balance (${directFailureReason || "low liquidity"}); queued for manual review.`;
      await releaseProcessingPayoutToPending(ticket.id, note);
      return {
        processed: false,
        mode: "MANUAL",
        ticket: { ...claimed, status: "PENDING", autoPayoutNote: note },
        message: "Queued for manual review due to low liquidity wallet balance.",
      };
    }

    const sourceDef = POOL_SUPPORTED_ASSETS[sourceAssetKey];
    const sourceStat = balances[sourceAssetKey];
    const sourcePrice =
      sourceDef.symbol === "USDT" ? 1 : await getFreshTokenPriceUsd(sourceDef.symbol);
    if (!sourcePrice || !sourceStat?.address) {
      await releaseProcessingPayoutToPending(
        ticket.id,
        `Alternate ${sourceDef.symbol} price/wallet unavailable; queued for manual review.`
      );
      return {
        processed: false,
        mode: "MANUAL",
        ticket: { ...claimed, status: "PENDING" },
        message: "Queued for manual review.",
      };
    }

    // Add tiny 1.5% buffer on input to account for swap spread so partner gets ~100% of owed USD
    const sourceAmountAtomic = computePayoutAtomicDown(
      ticket.amountUsd * 1.015,
      sourceDef.decimals,
      sourcePrice
    );
    if (
      sourceAmountAtomic <= 0n ||
      (sourceAssetKey === "ltc:LTC" && sourceAmountAtomic <= LTC_DUST_THRESHOLD_SATOSHIS)
    ) {
      await releaseProcessingPayoutToPending(
        ticket.id,
        `Computed ${sourceDef.symbol} swap input below dust floor; queued for manual review.`
      );
      return {
        processed: false,
        mode: "MANUAL",
        ticket: { ...claimed, status: "PENDING" },
        message: "Queued for manual review.",
      };
    }

    const quote = await createZeroFeePayoutSwapQuote({
      sourceAssetKey,
      targetAssetKey,
      sourceAmountAtomic,
      recipientAddress: ticket.destinationAddress,
      refundAddress: sourceStat.address,
      targetAmountUsd: ticket.amountUsd,
      targetPriceUsd: targetPrice,
    });

    // Persist swap intent BEFORE sending any funds!
    await recordPayoutSwapIntent(ticket.id, {
      sourceAssetKey,
      sourceAmountAtomic: sourceAmountAtomic.toString(),
      swapDepositAddress: quote.depositAddress,
      swapExpiresAt: quote.expiresAt,
    });

    const swapFundRes = await sendFromLiquidityWallet({
      assetKey: sourceAssetKey,
      toAddress: quote.depositAddress,
      amountAtomic: sourceAmountAtomic,
      enforceMinReserve: true,
      enforceConfirmedUnreserved: true,
      onBroadcast: async (sourceTxHash) => {
        didBroadcastAnyTx = true;
        await recordPayoutBroadcast(ticket.id, { kind: "SWAP_SOURCE", sourceTxHash });
      },
    });

    sendDiscordPayoutNotice(
      `Partner Payout Swapping · $${ticket.amountUsd.toFixed(2)}`,
      `Funding **${sourceDef.symbol} → ${targetDef.symbol}** cross-asset payout\n[Funding tx](${swapFundRes.explorerUrl})`,
      0xc0c6de
    ).catch(() => {});

    return {
      processed: true,
      mode: "CROSS_ASSET_SWAP",
      ticket: {
        ...claimed,
        autoPayoutMode: "CROSS_ASSET_SWAP",
        sourceAssetKey,
        sourceTxHash: swapFundRes.txHash,
        swapDepositAddress: quote.depositAddress,
      },
      message: `Swapping ${sourceDef.symbol} → ${targetDef.symbol} automatically to your wallet.`,
    };
  } catch (err: any) {
    if (didBroadcastAnyTx) {
      return {
        processed: true,
        mode: claimed.autoPayoutMode || "DIRECT",
        ticket: claimed,
        message: "Withdrawal already broadcast and finalizing.",
      };
    }
    const note = `Auto-payout fallback to manual review: ${String(err?.message || err).slice(0, 180)}`;
    await releaseProcessingPayoutToPending(ticket.id, note);
    return {
      processed: false,
      mode: "MANUAL",
      ticket: { ...claimed, status: "PENDING", autoPayoutNote: note },
      message: "Queued for manual review.",
    };
  }
}

/**
 * Reconciles PROCESSING auto-payouts (direct tx recovery or cross-asset swap settlement polling).
 * Never re-sends funds.
 */
export async function reconcileStuckAutoPayouts(): Promise<number> {
  const list = await listProcessingAutoPayouts();
  let finalized = 0;

  for (const ticket of list) {
    try {
      // Case A: Direct payout already broadcast its txHash before process crashed
      if (ticket.txHash) {
        await completeAdminPayout(ticket.id, ticket.txHash, "AUTO_PAYOUT");
        finalized++;
        continue;
      }

      // Case B: Cross-asset swap fallback — poll solver status until SETTLED
      if (ticket.swapDepositAddress && ticket.sourceTxHash) {
        const url = new URL(`${ONECLICK_API}/status`);
        url.searchParams.set("depositAddress", ticket.swapDepositAddress);
        const res = await fetch(url.toString(), {
          headers: buildOneClickHeaders(),
          signal: AbortSignal.timeout(6000),
        });
        if (!res.ok) continue;
        const data = await res.json().catch(() => ({}));
        const status = String(data?.status || "").toUpperCase();
        if (status === "SUCCESS") {
          const destHash =
            data?.swapDetails?.destinationChainTxHashes?.[0]?.hash || ticket.sourceTxHash;
          await completeAdminPayout(ticket.id, String(destHash), "AUTO_PAYOUT_SWAP");
          sendDiscordPayoutNotice(
            `Partner Payout Completed · $${ticket.amountUsd.toFixed(2)}`,
            `Cross-asset swap settled in **${ticket.targetAsset} (${ticket.targetChain})**`
          ).catch(() => {});
          finalized++;
        } else if (status === "REFUNDED" || status === "FAILED") {
          // Funds refunded back to our source liquidity wallet -> alert admin (do NOT auto-retry blindly)
          sendDiscordPayoutNotice(
            `Partner Swap Payout Needs Review · $${ticket.amountUsd.toFixed(2)}`,
            `Cross-asset swap returned **${status}** for \`${ticket.id}\` — check source wallet.`,
            0xf59e0b
          ).catch(() => {});
        }
      }
    } catch (err) {
      console.warn(`[PartnerAutoPayout] Reconcile warning for ${ticket.id}:`, err);
    }
  }

  return finalized;
}
