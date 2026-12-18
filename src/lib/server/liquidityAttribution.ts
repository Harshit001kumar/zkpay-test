import { formatUnits } from "viem";
import { getMongoDb } from "./mongodb";
import {
  POOL_SUPPORTED_ASSETS,
  type PoolAssetDefinition,
  resolvePoolAsset,
} from "./liquidityConfig";
import type {
  AssetLiquidityStatus,
  InTransitPoolSweepSummary,
} from "./liquidityWallets";
import type { ProxySwapOrder } from "./proxySwapStore";

type PoolAssetKey = PoolAssetDefinition["assetKey"];

export interface AssetSnapshotEntry {
  tokens: number;
  inTransitTokens: number;
  priceUsd: number;
  usd: number;
}

export interface LiquidityCheckpointDoc {
  createdAt: number;
  balances: Record<PoolAssetKey, AssetSnapshotEntry>;
  inTransitUsd: number;
  totalEquityUsd: number;
}

export interface LiquidityAttribution24h {
  hasBaseline: boolean;
  windowHours: number;
  baselineEquityUsd: number;
  currentEquityUsd: number;
  totalChangeUsd: number;
  swapProfitUsd: number;
  marketPriceDriftUsd: number;
  externalFlowUsd: number;
}

const CHECKPOINT_INTERVAL_MS = 60 * 60_000; // 1 hour
const MIN_BASELINE_AGE_MS = 45 * 60_000; // start attributing once >= 45m baseline exists
const TARGET_WINDOW_MS = 24 * 60 * 60_000;
const MAX_WINDOW_MS = 36 * 60 * 60_000;
const RETENTION_MS = 30 * 24 * 60 * 60_000;
const EXTERNAL_FLOW_NOISE_USD = 0.05;

let lastCheckpointSavedAt = 0;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function parseAtomicOrHuman(human?: string, atomic?: string, decimals = 6): number {
  const h = Number.parseFloat(human || "");
  if (Number.isFinite(h) && h > 0) return h;
  if (!atomic || atomic === "0") return 0;
  try {
    return Number(formatUnits(BigInt(atomic), decimals));
  } catch {
    return 0;
  }
}

export function buildCheckpointSnapshot(
  balances: Record<PoolAssetKey, AssetLiquidityStatus>,
  inTransit: InTransitPoolSweepSummary,
  nowMs = Date.now()
): LiquidityCheckpointDoc {
  const keys: PoolAssetKey[] = ["ltc:LTC", "sol:SOL", "polygon:USDT"];
  const snapBalances = {} as Record<PoolAssetKey, AssetSnapshotEntry>;
  let totalOnChainUsd = 0;

  for (const k of keys) {
    const b = balances[k];
    const tokens = b?.configured ? Number.parseFloat(b.onChainBalanceFormatted || "0") || 0 : 0;
    const transitTok = inTransit.byAsset[k]?.tokens || 0;
    const priceUsd = Number(b?.priceUsd || (k === "polygon:USDT" ? 1 : 0));
    const onChainUsd = Number(b?.totalUsd || 0);
    const transitUsd = Number(inTransit.byAsset[k]?.usd || 0);
    totalOnChainUsd += onChainUsd;
    snapBalances[k] = {
      tokens,
      inTransitTokens: transitTok,
      priceUsd,
      usd: round2(onChainUsd + transitUsd),
    };
  }

  return {
    createdAt: nowMs,
    balances: snapBalances,
    inTransitUsd: round2(inTransit.totalInTransitUsd),
    totalEquityUsd: round2(totalOnChainUsd + inTransit.totalInTransitUsd),
  };
}

/**
 * Pure decomposition of total pool USD equity change between `baseline` and `current`:
 *   totalChangeUsd = swapProfitUsd + marketPriceDriftUsd + externalFlowUsd
 * Values swap profit at execution/fee rates so subsequent LTC/SOL market dips are
 * attributed to `marketPriceDriftUsd` rather than falsely penalizing swap profitability.
 */
export function computeLiquidityAttribution(params: {
  baseline: LiquidityCheckpointDoc;
  current: LiquidityCheckpointDoc;
  settledPoolOrders: ProxySwapOrder[];
  spreadBufferBps?: number;
}): LiquidityAttribution24h {
  const { baseline, current, settledPoolOrders } = params;
  const spreadBps = Math.max(0, Math.min(500, Number(params.spreadBufferBps ?? 25)));
  const keys: PoolAssetKey[] = ["ltc:LTC", "sol:SOL", "polygon:USDT"];

  const expectedSwapTokenDelta: Record<PoolAssetKey, number> = {
    "ltc:LTC": 0,
    "sol:SOL": 0,
    "polygon:USDT": 0,
  };

  let rawSwapProfitUsd = 0;

  for (const o of settledPoolOrders) {
    if (o.fulfillmentMode !== "INTERNAL_POOL" || o.status !== "SETTLED") continue;
    const originDef = resolvePoolAsset(o.originAssetId, o.chain);
    const destDef = resolvePoolAsset(o.destinationAssetId || o.toAsset, o.destinationChain);
    if (!originDef || !destDef) continue;

    const inTokens = parseAtomicOrHuman(o.totalAmountFormatted, o.totalAmountIn, originDef.decimals);
    const outTokens = parseAtomicOrHuman(
      o.settledAmountFormatted || o.expectedAmountOutFormatted,
      o.expectedAmountOut,
      destDef.decimals
    );

    const sweepGasTok = originDef.assetKey === "ltc:LTC" ? 0.00003 : originDef.assetKey === "sol:SOL" ? 0.000005 : 0;
    const payoutGasTok = destDef.assetKey === "ltc:LTC" ? 0.00003 : destDef.assetKey === "sol:SOL" ? 0.000005 : 0;

    expectedSwapTokenDelta[originDef.assetKey] += Math.max(0, inTokens - sweepGasTok);
    expectedSwapTokenDelta[destDef.assetKey] -= outTokens + payoutGasTok;

    const avgOriginPrice =
      ((baseline.balances[originDef.assetKey]?.priceUsd || 0) +
        (current.balances[originDef.assetKey]?.priceUsd || 0)) /
        2 ||
      current.balances[originDef.assetKey]?.priceUsd ||
      0;
    const avgDestPrice =
      ((baseline.balances[destDef.assetKey]?.priceUsd || 0) +
        (current.balances[destDef.assetKey]?.priceUsd || 0)) /
        2 ||
      current.balances[destDef.assetKey]?.priceUsd ||
      0;

    let zkFeeTokens = 0;
    if (o.zkpayFeeAmount) {
      zkFeeTokens = parseAtomicOrHuman(undefined, o.zkpayFeeAmount, originDef.decimals);
    } else if (o.feeAmount) {
      const totFee = parseAtomicOrHuman(undefined, o.feeAmount, originDef.decimals);
      const partFee = parseAtomicOrHuman(undefined, o.partnerFeeAmount, originDef.decimals);
      zkFeeTokens = Math.max(0, totFee - partFee);
    }
    const payoutFixedUsd = o.payoutFixedFeeAmount
      ? parseAtomicOrHuman(undefined, o.payoutFixedFeeAmount, 6)
      : 0;
    const netInTokens = parseAtomicOrHuman(undefined, o.netSwapAmount, originDef.decimals);
    const spreadUsd = (netInTokens * avgOriginPrice * spreadBps) / 10000;
    const gasUsd = sweepGasTok * avgOriginPrice + payoutGasTok * avgDestPrice;

    rawSwapProfitUsd += zkFeeTokens * avgOriginPrice + payoutFixedUsd + spreadUsd - gasUsd;
  }

  let rawExternalFlowUsd = 0;
  for (const k of keys) {
    const prevTotalTok =
      (baseline.balances[k]?.tokens || 0) + (baseline.balances[k]?.inTransitTokens || 0);
    const currTotalTok =
      (current.balances[k]?.tokens || 0) + (current.balances[k]?.inTransitTokens || 0);
    const actualDeltaTok = currTotalTok - prevTotalTok;
    const unexplainedTok = actualDeltaTok - expectedSwapTokenDelta[k];
    const currPrice = current.balances[k]?.priceUsd || (k === "polygon:USDT" ? 1 : 0);
    rawExternalFlowUsd += unexplainedTok * currPrice;
  }

  const externalFlowUsd =
    Math.abs(rawExternalFlowUsd) >= EXTERNAL_FLOW_NOISE_USD ? round2(rawExternalFlowUsd) : 0;
  const totalChangeUsd = round2(current.totalEquityUsd - baseline.totalEquityUsd);
  const swapProfitUsd = round2(rawSwapProfitUsd);
  const marketPriceDriftUsd = round2(totalChangeUsd - externalFlowUsd - swapProfitUsd);
  const windowHours = Math.max(
    0.1,
    Math.round(((current.createdAt - baseline.createdAt) / 3_600_000) * 10) / 10
  );

  return {
    hasBaseline: true,
    windowHours,
    baselineEquityUsd: baseline.totalEquityUsd,
    currentEquityUsd: current.totalEquityUsd,
    totalChangeUsd,
    swapProfitUsd,
    marketPriceDriftUsd,
    externalFlowUsd,
  };
}

export async function getOrRecordLiquidityAttribution24h(params: {
  balances: Record<PoolAssetKey, AssetLiquidityStatus>;
  inTransit: InTransitPoolSweepSummary;
  spreadBufferBps?: number;
  nowMs?: number;
}): Promise<LiquidityAttribution24h> {
  const nowMs = params.nowMs ?? Date.now();
  const current = buildCheckpointSnapshot(params.balances, params.inTransit, nowMs);
  const fallback: LiquidityAttribution24h = {
    hasBaseline: false,
    windowHours: 0,
    baselineEquityUsd: current.totalEquityUsd,
    currentEquityUsd: current.totalEquityUsd,
    totalChangeUsd: 0,
    swapProfitUsd: 0,
    marketPriceDriftUsd: 0,
    externalFlowUsd: 0,
  };

  try {
    const db = await getMongoDb();
    if (!db) return fallback;

    const snapCol = db.collection<LiquidityCheckpointDoc>("liquidity_snapshots");

    // Only persist checkpoint when no configured wallet suffered an unrecovered $0 RPC outage
    const hasUnrecoveredRpcZero = Object.values(params.balances).some(
      (b) => b.configured && Boolean(b.error) && !b.staleRpcFallback
    );

    if (!hasUnrecoveredRpcZero && nowMs - lastCheckpointSavedAt >= CHECKPOINT_INTERVAL_MS) {
      const latest = await snapCol.findOne({}, { sort: { createdAt: -1 } as any });
      if (!latest || nowMs - latest.createdAt >= CHECKPOINT_INTERVAL_MS) {
        await snapCol.insertOne({ ...current });
        lastCheckpointSavedAt = nowMs;
        await snapCol.deleteMany({ createdAt: { $lt: nowMs - RETENTION_MS } } as any).catch(() => {});
      } else {
        lastCheckpointSavedAt = latest.createdAt;
      }
    }

    const candidates = await snapCol
      .find({
        createdAt: {
          $gte: nowMs - MAX_WINDOW_MS,
          $lte: nowMs - MIN_BASELINE_AGE_MS,
        },
      } as any)
      .sort({ createdAt: 1 })
      .limit(48)
      .toArray();

    if (!candidates || candidates.length === 0) {
      return fallback;
    }

    const targetTs = nowMs - TARGET_WINDOW_MS;
    let baseline = candidates[0];
    let bestDiff = Math.abs(baseline.createdAt - targetTs);
    for (const c of candidates) {
      const diff = Math.abs(c.createdAt - targetTs);
      if (diff < bestDiff) {
        bestDiff = diff;
        baseline = c;
      }
    }

    const settledPoolOrders = await db
      .collection<ProxySwapOrder>("proxy_swap_orders")
      .find(
        {
          fulfillmentMode: "INTERNAL_POOL",
          status: "SETTLED",
          createdAt: { $gte: baseline.createdAt, $lte: nowMs },
        } as any,
        { projection: { encryptedPrivateKey: 0 } as any }
      )
      .toArray();

    return computeLiquidityAttribution({
      baseline,
      current,
      settledPoolOrders,
      spreadBufferBps: params.spreadBufferBps,
    });
  } catch (err) {
    console.warn("[LiquidityAttribution] 24h drift warning:", err);
    return fallback;
  }
}
