import { formatUnits } from "viem";
import { normalizeChain, SWAP_ALLOWED_TOKENS } from "@/lib/constants";
import { toPublicAssetId } from "./upstreamAssets";
import { getMongoDb } from "./mongodb";
import { getRecentProxyOrders, type ProxySwapOrder } from "./proxySwapStore";
import type { DirectSwapOrder } from "./directSwapStore";
import { getRecentRebalances, type LiquidityRebalanceRecord } from "./liquidityRebalance";
import { getLiquidityBalances } from "./liquidityWallets";
import { getLiveTokenPriceUsd } from "./priceService";
import { getResilientPublicClientForChain } from "./rpcConfig";
import { getRelayerAddress } from "./relayer";
import { getExplorerTxUrl } from "./proxyForwarder";
import {
  hydratePartnerTokenBalancesIfMissing,
  evaluatePartnerBalanceWithPrices,
  type PartnerBalanceRecord,
} from "./partnerBalanceStore";

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

export function resolveAuditTokenMeta(
  originAssetId?: string,
  fromAsset?: string,
  chain?: string
): { symbol: string; decimals: number } {
  const pubOriginId = toPublicAssetId(originAssetId || "").toLowerCase();
  const match = SWAP_ALLOWED_TOKENS.find(
    (t) => t.assetId.toLowerCase() === pubOriginId
  );
  if (match) {
    return { symbol: match.symbol.toUpperCase(), decimals: match.decimals };
  }

  const normChain = normalizeChain(chain) || (chain || "").toLowerCase();
  let sym = (fromAsset || "").trim().toUpperCase();
  if (sym === "BASE" || sym === "ARB") sym = "ETH";
  else if (sym === "BSC") sym = "BNB";
  else if (sym === "POLYGON") sym = "POL";
  else if (sym === "V2_1") {
    sym = originAssetId?.includes("3hpYoaLtt8MP1Z2GH1U473DMRKgr") ? "USDT" : "USDC";
  }

  if (sym.includes("USDC") || sym.includes("USDT")) {
    const isBsc =
      normChain === "bsc" ||
      (originAssetId || "").toLowerCase().includes(":bnb") ||
      (originAssetId || "").toLowerCase().includes("56_");
    return { symbol: sym, decimals: isBsc ? 18 : 6 };
  }
  if (sym === "TRX" || sym === "V2_1") return { symbol: sym, decimals: 6 };
  if (sym.includes("SOL")) return { symbol: "SOL", decimals: 9 };
  if (sym.includes("BTC") || sym.includes("WBTC") || sym.includes("LTC")) {
    return { symbol: sym, decimals: 8 };
  }
  return { symbol: sym || "USDC", decimals: 18 };
}

function atomicToNum(atomic?: string, decimals = 6): number {
  if (!atomic || atomic === "0") return 0;
  const clean = atomic.trim();
  if (!clean) return 0;
  try {
    if (clean.includes(".")) {
      const n = parseFloat(clean);
      return Number.isFinite(n) ? n : 0;
    }
    return Number(formatUnits(BigInt(clean), decimals));
  } catch {
    return 0;
  }
}

/**
 * Pure estimator for ZkPay's out-of-pocket network gas cost (in USD) on a proxy swap order.
 * Native SOL/LTC/ETH/BNB/POL solver forwards deduct gas directly from the user's proxy deposit ($0 ZkPay gas).
 */
export function estimateZkpayGasUsdForOrder(
  order: Pick<
    ProxySwapOrder,
    | "fulfillmentMode"
    | "status"
    | "sweepStatus"
    | "chain"
    | "destinationChain"
    | "fromAsset"
    | "originAssetId"
    | "destinationTxHash"
    | "refundTxHash"
    | "relayerGasAdvanceCount"
  >,
  prices: Record<string, number>
): number {
  const origChain = normalizeChain(order.chain) || (order.chain || "").toLowerCase();
  const dstChain =
    normalizeChain(order.destinationChain) || (order.destinationChain || "").toLowerCase();
  const { symbol } = resolveAuditTokenMeta(order.originAssetId, order.fromAsset, origChain);

  const polUsd = prices.POL || 0.25;
  const ethUsd = prices.ETH || 2600;
  const bnbUsd = prices.BNB || 580;
  const solUsd = prices.SOL || 140;
  const ltcUsd = prices.LTC || 80;

  if (order.fulfillmentMode === "INTERNAL_POOL") {
    let gasUsd = 0;
    if (order.status === "SETTLED" || Boolean(order.destinationTxHash)) {
      if (dstChain === "polygon") gasUsd += 0.003 * polUsd;
      else if (dstChain === "ltc") gasUsd += 0.00003 * ltcUsd;
      else if (dstChain === "sol") gasUsd += 0.000005 * solUsd;
    }
    if (order.sweepStatus === "SWEPT") {
      if (origChain === "polygon") gasUsd += 0.0055 * polUsd;
      else if (origChain === "ltc") gasUsd += 0.00003 * ltcUsd;
      else if (origChain === "sol") gasUsd += 0.000005 * solUsd;
    }
    if (order.status === "REFUNDED" && origChain === "polygon") {
      gasUsd += 0.0045 * polUsd;
    }
    return round4(gasUsd);
  }

  // Solver Proxy Mode: native origin tokens self-fund gas out of the user's deposit
  const isNativeOrigin =
    symbol === "ETH" ||
    symbol === "BNB" ||
    symbol === "POL" ||
    symbol === "MATIC" ||
    symbol === "SOL" ||
    symbol === "LTC";

  if (isNativeOrigin) {
    return 0;
  }

  const hadOnChainWork =
    order.status === "FORWARDED" ||
    order.status === "SETTLED" ||
    order.status === "REFUNDED" ||
    (order.relayerGasAdvanceCount || 0) > 0;

  if (!hadOnChainWork) return 0;

  if (origChain === "polygon") {
    // EIP-3009 USDC Multicall3 (~200k gas) or ERC-20 advance + 2 transfers + dust sweep (~220k gas @ ~40 gwei)
    return round4(0.0085 * polUsd);
  }
  if (origChain === "base" || origChain === "arb") {
    // L2 execution + L1 blob fee (~0.000002 ETH)
    return round4(0.000002 * ethUsd);
  }
  if (origChain === "bsc") {
    // Dynamic BNB advance + 2 BEP-20 transfers + dust sweep (~200k gas @ ~0.15-0.5 gwei)
    return round4(0.00008 * bnbUsd);
  }
  return 0;
}

export interface AuditSwapAnomaly {
  swapId: string;
  createdAt: number;
  mode: "INTERNAL_POOL" | "SOLVER_PROXY";
  status: string;
  pair: string;
  amountUsd: number;
  zkpayFeeUsd: number;
  partnerFeeUsd: number;
  estGasUsd: number;
  netAfterGasUsd: number;
  reason: string;
  explorerUrl: string | null;
}

export async function runProfitAudit(options?: { days?: number; limit?: number }) {
  const days = options?.days && options.days > 0 ? options.days : null;
  const limit = Math.min(2500, Math.max(50, options?.limit || 1000));
  const cutoffMs = days ? Date.now() - days * 86_400_000 : 0;

  const [db, ltcP, solP, ethP, bnbP, polP, btcP, trxP, liqBalances] = await Promise.all([
    getMongoDb(),
    getLiveTokenPriceUsd("LTC").catch(() => 80),
    getLiveTokenPriceUsd("SOL").catch(() => 140),
    getLiveTokenPriceUsd("ETH").catch(() => 2600),
    getLiveTokenPriceUsd("BNB").catch(() => 580),
    getLiveTokenPriceUsd("POL").catch(() => 0.25),
    getLiveTokenPriceUsd("BTC").catch(() => 90000),
    getLiveTokenPriceUsd("TRX").catch(() => 0.2),
    getLiquidityBalances().catch(() => null),
  ]);

  const prices: Record<string, number> = {
    USDC: 1,
    USDT: 1,
    DAI: 1,
    LTC: ltcP || 80,
    SOL: solP || 140,
    ETH: ethP || 2600,
    BNB: bnbP || 580,
    POL: polP || 0.25,
    MATIC: polP || 0.25,
    BTC: btcP || 90000,
    TRX: trxP || 0.2,
  };

  let proxyOrders: ProxySwapOrder[] = [];
  let directOrders: DirectSwapOrder[] = [];
  let rebalances: LiquidityRebalanceRecord[] = [];
  let partnerLiabilityUsd = { availableUsd: 0, pendingPayoutUsd: 0, totalWithdrawnUsd: 0 };

  if (db) {
    const query = cutoffMs > 0 ? { createdAt: { $gte: cutoffMs } } : {};
    const [pDocs, dDocs, rDocs, pBals] = await Promise.all([
      db
        .collection<ProxySwapOrder>("proxy_swap_orders")
        .find(query as any, { projection: { encryptedPrivateKey: 0 } as any })
        .sort({ createdAt: -1 })
        .limit(limit)
        .toArray(),
      db
        .collection<DirectSwapOrder>("direct_swap_orders")
        .find(query as any)
        .sort({ createdAt: -1 })
        .limit(limit)
        .toArray()
        .catch(() => []),
      db
        .collection<LiquidityRebalanceRecord>("liquidity_rebalances")
        .find(query as any)
        .sort({ createdAt: -1 })
        .limit(200)
        .toArray()
        .catch(() => []),
      db
        .collection("partner_balances")
        .find({})
        .toArray()
        .catch(() => []),
    ]);
    proxyOrders = pDocs;
    directOrders = dDocs;
    rebalances = rDocs;
    for (const rawBal of pBals) {
      const hydrated = await hydratePartnerTokenBalancesIfMissing(
        db,
        rawBal as unknown as PartnerBalanceRecord
      );
      const liveBal = evaluatePartnerBalanceWithPrices(hydrated, prices);
      partnerLiabilityUsd.availableUsd += Number(liveBal.availableBalanceUsd || 0);
      partnerLiabilityUsd.pendingPayoutUsd += Number(liveBal.pendingPayoutUsd || 0);
      partnerLiabilityUsd.totalWithdrawnUsd += Number(liveBal.totalWithdrawnUsd || 0);
    }
  } else {
    proxyOrders = (await getRecentProxyOrders(limit)).filter((o) => o.createdAt >= cutoffMs);
    directOrders = [];
    rebalances = (await getRecentRebalances(100)).filter((r) => r.createdAt >= cutoffMs);
  }

  let grossFeesCollectedUsd = 0;
  let partnerShareOwedUsd = 0;
  let zkpayGrossRevenueUsd = 0;
  let estimatedSwapGasUsd = 0;
  let unsettledAndRefundGasLossUsd = 0;

  const byRoute = {
    internalPool: {
      totalOrders: 0,
      settledCount: 0,
      refundedCount: 0,
      volumeUsd: 0,
      zkpayGrossUsd: 0,
      partnerUsd: 0,
      estGasUsd: 0,
      netAfterGasUsd: 0,
    },
    solverProxy: {
      totalOrders: 0,
      settledCount: 0,
      refundedCount: 0,
      volumeUsd: 0,
      zkpayGrossUsd: 0,
      partnerUsd: 0,
      estGasUsd: 0,
      netAfterGasUsd: 0,
    },
    directZeroFee: {
      totalOrders: directOrders.length,
      settledCount: 0,
      volumeUsd: 0,
      byChain: {} as Record<string, number>,
    },
  };

  const pairStats = new Map<
    string,
    {
      pair: string;
      mode: "INTERNAL_POOL" | "SOLVER_PROXY";
      settledCount: number;
      volumeUsd: number;
      zkpayGrossUsd: number;
      partnerUsd: number;
      estGasUsd: number;
      netAfterGasUsd: number;
    }
  >();

  const negativeMarginSwaps: AuditSwapAnomaly[] = [];
  const uncollectedFeeSwaps: AuditSwapAnomaly[] = [];
  const pendingPoolSweeps: AuditSwapAnomaly[] = [];
  const refundAndFailedGasDrains: AuditSwapAnomaly[] = [];

  for (const o of proxyOrders) {
    const mode = o.fulfillmentMode === "INTERNAL_POOL" ? "INTERNAL_POOL" : "SOLVER_PROXY";
    const routeBucket = mode === "INTERNAL_POOL" ? byRoute.internalPool : byRoute.solverProxy;
    routeBucket.totalOrders++;

    const origChain = normalizeChain(o.chain) || (o.chain || "").toLowerCase();
    const dstChain =
      normalizeChain(o.destinationChain) || (o.destinationChain || "").toLowerCase();
    const { symbol, decimals } = resolveAuditTokenMeta(o.originAssetId, o.fromAsset, origChain);
    const priceUsd = prices[symbol] || 0;

    const amountTokens =
      parseFloat(o.totalAmountFormatted) || atomicToNum(o.totalAmountIn, decimals);
    const amountUsd = round4(amountTokens * priceUsd);
    const pairLabel = `${symbol} (${origChain}) -> ${(o.toAsset || "").toUpperCase()} (${dstChain})`;

    const isCompleted = o.status === "SETTLED" || o.status === "FORWARDED";
    const isRefunded = o.status === "REFUNDED" || o.status === "REFUND_PENDING";
    if (isRefunded) routeBucket.refundedCount++;

    const estGasUsd = estimateZkpayGasUsdForOrder(o, prices);
    const txHash =
      o.destinationTxHash || o.forwardTxHash || o.feeTxHash || o.refundTxHash || o.depositTxHash;
    const explorerUrl = txHash
      ? getExplorerTxUrl(o.destinationTxHash ? dstChain : origChain, txHash)
      : null;

    if (isCompleted) {
      routeBucket.settledCount++;
      routeBucket.volumeUsd = round4(routeBucket.volumeUsd + amountUsd);

      const feeUnconfirmedOnSolver =
        mode === "SOLVER_PROXY" && o.feeConfirmedOnChain === false;

      let zkpayFeeUsd = 0;
      let partnerFeeUsd = 0;

      if (!feeUnconfirmedOnSolver) {
        if (o.zkpayFeeAmount !== undefined && o.zkpayFeeAmount !== "") {
          zkpayFeeUsd = atomicToNum(o.zkpayFeeAmount, decimals) * priceUsd;
        } else if (o.feeAmount) {
          zkpayFeeUsd = atomicToNum(o.feeAmount, decimals) * priceUsd;
        }
        if (o.payoutFixedFeeAmount && o.payoutFixedFeeAmount !== "0") {
          zkpayFeeUsd += atomicToNum(o.payoutFixedFeeAmount, 6) * 1.0;
        }
        if (typeof o.partnerFeeUsd === "number" && o.partnerFeeUsd > 0) {
          partnerFeeUsd = o.partnerFeeUsd;
        } else if (o.partnerFeeAmount) {
          partnerFeeUsd = atomicToNum(o.partnerFeeAmount, decimals) * priceUsd;
        }
      }

      zkpayFeeUsd = round4(zkpayFeeUsd);
      partnerFeeUsd = round4(partnerFeeUsd);
      const netAfterGasUsd = round4(zkpayFeeUsd - estGasUsd);

      grossFeesCollectedUsd += zkpayFeeUsd + partnerFeeUsd;
      partnerShareOwedUsd += partnerFeeUsd;
      zkpayGrossRevenueUsd += zkpayFeeUsd;
      estimatedSwapGasUsd += estGasUsd;

      routeBucket.zkpayGrossUsd = round4(routeBucket.zkpayGrossUsd + zkpayFeeUsd);
      routeBucket.partnerUsd = round4(routeBucket.partnerUsd + partnerFeeUsd);
      routeBucket.estGasUsd = round4(routeBucket.estGasUsd + estGasUsd);
      routeBucket.netAfterGasUsd = round4(routeBucket.netAfterGasUsd + netAfterGasUsd);

      const pairKey = `${mode}:${pairLabel}`;
      const existingPair = pairStats.get(pairKey) || {
        pair: pairLabel,
        mode,
        settledCount: 0,
        volumeUsd: 0,
        zkpayGrossUsd: 0,
        partnerUsd: 0,
        estGasUsd: 0,
        netAfterGasUsd: 0,
      };
      existingPair.settledCount++;
      existingPair.volumeUsd = round4(existingPair.volumeUsd + amountUsd);
      existingPair.zkpayGrossUsd = round4(existingPair.zkpayGrossUsd + zkpayFeeUsd);
      existingPair.partnerUsd = round4(existingPair.partnerUsd + partnerFeeUsd);
      existingPair.estGasUsd = round4(existingPair.estGasUsd + estGasUsd);
      existingPair.netAfterGasUsd = round4(existingPair.netAfterGasUsd + netAfterGasUsd);
      pairStats.set(pairKey, existingPair);

      if (netAfterGasUsd < 0) {
        negativeMarginSwaps.push({
          swapId: o.swapId,
          createdAt: o.createdAt,
          mode,
          status: o.status,
          pair: pairLabel,
          amountUsd,
          zkpayFeeUsd,
          partnerFeeUsd,
          estGasUsd,
          netAfterGasUsd,
          reason:
            zkpayFeeUsd === 0
              ? o.feeNote || "0 fee collected while ZkPay paid network gas"
              : `Gas ($${estGasUsd.toFixed(4)}) exceeded ZkPay net fee ($${zkpayFeeUsd.toFixed(4)})`,
          explorerUrl,
        });
      }

      if (mode === "SOLVER_PROXY" && (feeUnconfirmedOnSolver || zkpayFeeUsd <= 0)) {
        uncollectedFeeSwaps.push({
          swapId: o.swapId,
          createdAt: o.createdAt,
          mode,
          status: o.status,
          pair: pairLabel,
          amountUsd,
          zkpayFeeUsd,
          partnerFeeUsd,
          estGasUsd,
          netAfterGasUsd,
          reason:
            o.feeNote ||
            (o.feeConfirmedOnChain === false
              ? "Fee transfer unconfirmed or rolled into solver"
              : "0 ZkPay fee recorded on completed solver swap"),
          explorerUrl,
        });
      }

      if (mode === "INTERNAL_POOL" && o.status === "SETTLED" && o.sweepStatus !== "SWEPT") {
        pendingPoolSweeps.push({
          swapId: o.swapId,
          createdAt: o.createdAt,
          mode,
          status: `${o.status} (${o.sweepStatus || "PENDING_SWEEP"})`,
          pair: pairLabel,
          amountUsd,
          zkpayFeeUsd,
          partnerFeeUsd,
          estGasUsd,
          netAfterGasUsd,
          reason: `Payout sent to user, but $${amountUsd.toFixed(2)} ${symbol} deposit is still in proxy ${o.proxyDepositAddress}`,
          explorerUrl,
        });
      }
    } else if (estGasUsd > 0) {
      unsettledAndRefundGasLossUsd += estGasUsd;
      routeBucket.estGasUsd = round4(routeBucket.estGasUsd + estGasUsd);
      routeBucket.netAfterGasUsd = round4(routeBucket.netAfterGasUsd - estGasUsd);

      refundAndFailedGasDrains.push({
        swapId: o.swapId,
        createdAt: o.createdAt,
        mode,
        status: o.status,
        pair: pairLabel,
        amountUsd,
        zkpayFeeUsd: 0,
        partnerFeeUsd: 0,
        estGasUsd,
        netAfterGasUsd: round4(-estGasUsd),
        reason: o.error || `Relayer gas spent (${o.relayerGasAdvanceCount || 1}x advance) on ${o.status} order`,
        explorerUrl,
      });
    }
  }

  for (const d of directOrders) {
    const origChain = normalizeChain(d.originChain) || (d.originChain || "").toLowerCase();
    const { symbol, decimals } = resolveAuditTokenMeta(d.originAssetId, d.fromAsset, origChain);
    const priceUsd = prices[symbol] || 0;
    const amt =
      parseFloat(d.totalAmountFormatted) || atomicToNum(d.totalAmountIn, decimals);
    const usd = round4(amt * priceUsd);
    const st = (d.lastKnownStatus || "").toUpperCase();
    if (st === "SUCCESS" || st === "SETTLED") {
      byRoute.directZeroFee.settledCount++;
      byRoute.directZeroFee.volumeUsd = round4(byRoute.directZeroFee.volumeUsd + usd);
    }
    byRoute.directZeroFee.byChain[origChain || "unknown"] =
      (byRoute.directZeroFee.byChain[origChain || "unknown"] || 0) + 1;
  }

  let rebalanceSlippageCostUsd = 0;
  const rebalanceLosses: Array<{
    rebalanceId: string;
    createdAt: number;
    pair: string;
    amountInUsd: number;
    amountOutUsd: number;
    slippageUsd: number;
    status: string;
  }> = [];

  for (const r of rebalances) {
    if (r.status !== "SETTLED") continue;
    const inUsd = Number(r.amountInUsd || 0);
    const outPrice = prices[r.toSymbol] || 1;
    const outTokens = parseFloat(r.settledAmountOutFormatted || r.estimatedAmountOutFormatted || "0");
    const outUsd =
      typeof r.settledAmountOutUsd === "number" && r.settledAmountOutUsd > 0
        ? r.settledAmountOutUsd
        : round4(outTokens * outPrice);
    const diffUsd = round4(inUsd - outUsd);
    if (diffUsd > 0) {
      rebalanceSlippageCostUsd += diffUsd;
    }
    rebalanceLosses.push({
      rebalanceId: r.rebalanceId,
      createdAt: r.createdAt,
      pair: `${r.fromSymbol} (${r.fromChain}) -> ${r.toSymbol} (${r.toChain})`,
      amountInUsd: round4(inUsd),
      amountOutUsd: round4(outUsd),
      slippageUsd: diffUsd,
      status: r.status,
    });
  }

  // Live Relayer gas tank check across Polygon, Base, and BSC
  let relayerAddress: string | null = null;
  const relayerBalances: Record<string, { symbol: string; balance: string; usd: number }> = {};
  try {
    relayerAddress = getRelayerAddress();
    if (relayerAddress) {
      const [polyWei, baseWei, bscWei] = await Promise.all([
        getResilientPublicClientForChain("polygon")
          .getBalance({ address: relayerAddress as `0x${string}` })
          .catch(() => 0n),
        getResilientPublicClientForChain("base")
          .getBalance({ address: relayerAddress as `0x${string}` })
          .catch(() => 0n),
        getResilientPublicClientForChain("bsc")
          .getBalance({ address: relayerAddress as `0x${string}` })
          .catch(() => 0n),
      ]);
      const pNum = Number(formatUnits(polyWei, 18));
      const eNum = Number(formatUnits(baseWei, 18));
      const bNum = Number(formatUnits(bscWei, 18));
      relayerBalances.polygon = {
        symbol: "POL",
        balance: pNum.toFixed(4),
        usd: round4(pNum * prices.POL),
      };
      relayerBalances.base = {
        symbol: "ETH",
        balance: eNum.toFixed(6),
        usd: round4(eNum * prices.ETH),
      };
      relayerBalances.bsc = {
        symbol: "BNB",
        balance: bNum.toFixed(5),
        usd: round4(bNum * prices.BNB),
      };
    }
  } catch {}

  grossFeesCollectedUsd = round4(grossFeesCollectedUsd);
  partnerShareOwedUsd = round4(partnerShareOwedUsd);
  zkpayGrossRevenueUsd = round4(zkpayGrossRevenueUsd);
  estimatedSwapGasUsd = round4(estimatedSwapGasUsd);
  unsettledAndRefundGasLossUsd = round4(unsettledAndRefundGasLossUsd);
  rebalanceSlippageCostUsd = round4(rebalanceSlippageCostUsd);

  const trueNetOperatingProfitUsd = round4(
    zkpayGrossRevenueUsd -
      estimatedSwapGasUsd -
      unsettledAndRefundGasLossUsd -
      rebalanceSlippageCostUsd
  );

  negativeMarginSwaps.sort((a, b) => a.netAfterGasUsd - b.netAfterGasUsd);

  const sortedPairs = Array.from(pairStats.values())
    .map((p) => ({
      ...p,
      avgNetPerSwapUsd: p.settledCount > 0 ? round4(p.netAfterGasUsd / p.settledCount) : 0,
    }))
    .sort((a, b) => a.netAfterGasUsd - b.netAfterGasUsd);

  return {
    generatedAt: new Date().toISOString(),
    windowDays: days ?? "all",
    scannedProxyOrders: proxyOrders.length,
    scannedDirectOrders: directOrders.length,
    pricesUsd: prices,
    bottomLine: {
      grossFeesCollectedUsd,
      partnerShareOwedUsd,
      zkpayGrossRevenueUsd,
      estimatedSwapGasUsd,
      unsettledAndRefundGasLossUsd,
      rebalanceSlippageCostUsd,
      trueNetOperatingProfitUsd,
      isProfitable: trueNetOperatingProfitUsd >= 0,
    },
    partnerLiabilitiesUsd: {
      availableUsd: round4(partnerLiabilityUsd.availableUsd),
      pendingPayoutUsd: round4(partnerLiabilityUsd.pendingPayoutUsd),
      totalWithdrawnUsd: round4(partnerLiabilityUsd.totalWithdrawnUsd),
    },
    byRoute,
    byPair: sortedPairs,
    leaks: {
      negativeMarginCount: negativeMarginSwaps.length,
      uncollectedFeeCount: uncollectedFeeSwaps.length,
      pendingPoolSweepsCount: pendingPoolSweeps.length,
      refundGasDrainCount: refundAndFailedGasDrains.length,
      negativeMarginSwaps: negativeMarginSwaps.slice(0, 40),
      uncollectedFeeSwaps: uncollectedFeeSwaps.slice(0, 40),
      pendingPoolSweeps: pendingPoolSweeps.slice(0, 40),
      refundAndFailedGasDrains: refundAndFailedGasDrains.slice(0, 40),
      rebalanceLosses: rebalanceLosses.slice(0, 25),
    },
    wallets: {
      relayerAddress,
      relayerBalances,
      poolBalances: liqBalances
        ? {
            ltc: {
              address: liqBalances["ltc:LTC"]?.address,
              balance: liqBalances["ltc:LTC"]?.onChainBalanceFormatted,
              usd: liqBalances["ltc:LTC"]?.totalUsd,
            },
            sol: {
              address: liqBalances["sol:SOL"]?.address,
              balance: liqBalances["sol:SOL"]?.onChainBalanceFormatted,
              usd: liqBalances["sol:SOL"]?.totalUsd,
            },
            polygonUsdt: {
              address: liqBalances["polygon:USDT"]?.address,
              balance: liqBalances["polygon:USDT"]?.onChainBalanceFormatted,
              usd: liqBalances["polygon:USDT"]?.totalUsd,
              polGas: liqBalances["polygon:USDT"]?.gasBalanceFormatted,
            },
          }
        : null,
    },
  };
}
