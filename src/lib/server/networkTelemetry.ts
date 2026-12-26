import { formatUnits } from "viem";
import { normalizeChain, SWAP_ALLOWED_TOKENS } from "@/lib/constants";
import { getMongoDb } from "./mongodb";
import { getLiquidityBalances } from "./liquidityWallets";
import { getLiveTokenPriceUsd } from "./priceService";
import { getExplorerTxUrl } from "./proxyForwarder";
import { toPublicAssetId } from "./upstreamAssets";

export type LiveTelemetryWindow = "24h" | "7d" | "all";

export const OBSERVATORY_CHAIN_IDS = [
  "base",
  "sol",
  "polygon",
  "ltc",
  "btc",
  "eth",
  "bsc",
  "tron",
] as const;

export type ObservatoryChainId = (typeof OBSERVATORY_CHAIN_IDS)[number];

export interface PublicChainTelemetry {
  id: ObservatoryChainId;
  inflowUsd: number;
  outflowUsd: number;
  totalVolumeUsd: number;
  swapCount: number;
  hasInstantPool: boolean;
  poolStatus: "READY" | "LOW" | "PAUSED" | "CROSS_CHAIN";
  poolUsd: number;
}

export interface PublicCorridorTelemetry {
  id: string;
  fromChain: string;
  toChain: string;
  volumeUsd: number;
  count: number;
  instantCount: number;
  topPair: string;
  sharePct: number;
}

export interface PublicRecentSwap {
  id: string;
  fromChain: string;
  toChain: string;
  fromAsset: string;
  toAsset: string;
  amountInFormatted: string;
  amountUsd: number;
  mode: "INSTANT" | "CROSS_CHAIN";
  settledAt: number;
  explorerUrl: string | null;
}

export interface NetworkTelemetryPayload {
  window: LiveTelemetryWindow;
  generatedAt: number;
  summary: {
    totalVolumeUsd: number;
    settledCount: number;
    instantPoolSharePct: number;
    activeCorridors: number;
    activeChains: number;
    poolLiquidityUsd: number;
  };
  chains: PublicChainTelemetry[];
  corridors: PublicCorridorTelemetry[];
  recentSwaps: PublicRecentSwap[];
}

export interface TelemetryOrderRecord {
  swapId: string;
  fromChain: string;
  toChain: string;
  fromAsset: string;
  toAsset: string;
  originAssetId?: string;
  totalAmountFormatted?: string;
  totalAmountIn?: string;
  mode: "INSTANT" | "CROSS_CHAIN";
  createdAt: number;
  explorerUrl: string | null;
}

const CACHE_TTL_MS = 30_000;
const POOL_CACHE_TTL_MS = 60_000;
const MAX_DOCS_PER_COLLECTION = 1_000;
const WINDOW_MS: Record<LiveTelemetryWindow, number> = {
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  all: Number.POSITIVE_INFINITY,
};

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
  "mempool.space",
  "tronscan.org",
]);

const POOL_CHAIN_BY_KEY: Record<string, ObservatoryChainId> = {
  "ltc:LTC": "ltc",
  "sol:SOL": "sol",
  "polygon:USDT": "polygon",
};

const telemetryCache = new Map<
  LiveTelemetryWindow,
  { data: NetworkTelemetryPayload; fetchedAt: number }
>();

let cachedPoolSnapshot: {
  byChain: Partial<Record<ObservatoryChainId, { usd: number; status: "READY" | "LOW" | "PAUSED" }>>;
  totalUsd: number;
  fetchedAt: number;
} | null = null;

function sanitizePublicExplorerUrl(url?: string | null): string | null {
  if (!url || typeof url !== "string") return null;
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== "https:") return null;
    const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
    if (!SAFE_EXPLORER_HOSTS.has(host)) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function normalizeSymbol(rawAsset?: string, originAssetId?: string, chain?: string): {
  symbol: string;
  decimals: number;
} {
  const pubId = toPublicAssetId(originAssetId || "").toLowerCase();
  const byId = SWAP_ALLOWED_TOKENS.find((t) => t.assetId.toLowerCase() === pubId);
  if (byId) return { symbol: byId.symbol.toUpperCase(), decimals: byId.decimals };

  const clean = (rawAsset || "").trim().toUpperCase();
  const normChain = normalizeChain(chain) || "";
  if (clean && clean.length <= 10) {
    const match = SWAP_ALLOWED_TOKENS.find(
      (t) => t.symbol.toUpperCase() === clean && (!normChain || t.blockchain === normChain)
    );
    if (match) return { symbol: match.symbol.toUpperCase(), decimals: match.decimals };
    return {
      symbol: clean,
      decimals:
        clean === "USDC" || clean === "USDT" || clean === "TRX"
          ? normChain === "bsc"
            ? 18
            : 6
          : clean === "SOL"
          ? 9
          : clean === "LTC" || clean === "BTC"
          ? 8
          : 18,
    };
  }
  return { symbol: "TOKEN", decimals: 6 };
}

function parseAmountNumber(
  formatted?: string,
  atomic?: string,
  decimals = 6
): number {
  const f = Number.parseFloat((formatted || "").trim());
  if (Number.isFinite(f) && f > 0) return f;
  const a = (atomic || "").trim();
  if (!a) return 0;
  try {
    if (a.includes(".")) {
      const n = Number.parseFloat(a);
      return Number.isFinite(n) && n > 0 ? n : 0;
    }
    const n = Number(formatUnits(BigInt(a), decimals));
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

function anonymizeSwapId(raw?: string): string {
  const clean = (raw || "").trim();
  if (!clean) return "swp_live";
  if (clean.length <= 16) return clean;
  return `${clean.slice(0, 10)}...${clean.slice(-4)}`;
}

function roundUsd(val: number): number {
  if (!Number.isFinite(val) || val <= 0) return 0;
  return Math.round(val * 100) / 100;
}

function formatCompactHumanAmount(amount: number, symbol: string): string {
  if (!Number.isFinite(amount) || amount <= 0) return "0";
  const upper = symbol.toUpperCase();
  if (upper === "USDC" || upper === "USDT" || upper === "DAI") {
    return amount.toFixed(2);
  }
  if (amount >= 100) return amount.toFixed(2);
  if (amount >= 1) return amount.toFixed(4).replace(/\.?0+$/, "");
  return amount.toFixed(6).replace(/\.?0+$/, "");
}

export function normalizeTelemetryWindow(raw?: string | null): LiveTelemetryWindow {
  const clean = (raw || "").trim().toLowerCase();
  if (clean === "7d") return "7d";
  if (clean === "all" || clean === "all_time" || clean === "alltime") return "all";
  return "24h";
}

/**
 * Pure aggregation helper (exported for unit verification).
 */
export function aggregateNetworkTelemetry(params: {
  window: LiveTelemetryWindow;
  orders: TelemetryOrderRecord[];
  pricesBySymbol: Record<string, number>;
  poolByChain?: Partial<Record<ObservatoryChainId, { usd: number; status: "READY" | "LOW" | "PAUSED" }>>;
  poolTotalUsd?: number;
  nowMs?: number;
}): NetworkTelemetryPayload {
  const nowMs = params.nowMs ?? Date.now();
  const windowMs = WINDOW_MS[params.window];
  const cutoff = Number.isFinite(windowMs) ? nowMs - windowMs : 0;
  const poolByChain = params.poolByChain || {};

  const chainMap = new Map<ObservatoryChainId, PublicChainTelemetry>();
  for (const id of OBSERVATORY_CHAIN_IDS) {
    const poolMeta = poolByChain[id];
    const hasInstantPool = id === "ltc" || id === "sol" || id === "polygon";
    chainMap.set(id, {
      id,
      inflowUsd: 0,
      outflowUsd: 0,
      totalVolumeUsd: 0,
      swapCount: 0,
      hasInstantPool,
      poolStatus: hasInstantPool ? poolMeta?.status || "READY" : "CROSS_CHAIN",
      poolUsd: hasInstantPool ? roundUsd(poolMeta?.usd || 0) : 0,
    });
  }

  const corridorMap = new Map<
    string,
    {
      fromChain: string;
      toChain: string;
      volumeUsd: number;
      count: number;
      instantCount: number;
      pairCounts: Map<string, number>;
    }
  >();

  let totalVolumeUsd = 0;
  let settledCount = 0;
  let instantCountTotal = 0;
  const recentSwaps: PublicRecentSwap[] = [];

  const filtered = params.orders
    .filter((o) => o.createdAt >= cutoff)
    .sort((a, b) => b.createdAt - a.createdAt);

  for (const ord of filtered) {
    const fromChain = normalizeChain(ord.fromChain) || (ord.fromChain || "").toLowerCase();
    const toChain = normalizeChain(ord.toChain) || (ord.toChain || "").toLowerCase();
    if (!fromChain || !toChain) continue;

    const fromMeta = normalizeSymbol(ord.fromAsset, ord.originAssetId, fromChain);
    const toSym = (ord.toAsset || "USDC").trim().toUpperCase();
    const amountNum = parseAmountNumber(
      ord.totalAmountFormatted,
      ord.totalAmountIn,
      fromMeta.decimals
    );
    const unitPrice =
      fromMeta.symbol === "USDC" || fromMeta.symbol === "USDT" || fromMeta.symbol === "DAI"
        ? 1
        : params.pricesBySymbol[fromMeta.symbol] || 0;
    const amountUsd = roundUsd(amountNum * unitPrice);

    totalVolumeUsd += amountUsd;
    settledCount += 1;
    if (ord.mode === "INSTANT") instantCountTotal += 1;

    const fromNode = chainMap.get(fromChain as ObservatoryChainId);
    if (fromNode) {
      fromNode.outflowUsd += amountUsd;
      fromNode.totalVolumeUsd += amountUsd;
      fromNode.swapCount += 1;
    }
    const toNode = chainMap.get(toChain as ObservatoryChainId);
    if (toNode) {
      toNode.inflowUsd += amountUsd;
      toNode.totalVolumeUsd += amountUsd;
      if (toChain !== fromChain) {
        toNode.swapCount += 1;
      }
    }

    const corrKey = `${fromChain}->${toChain}`;
    let corr = corridorMap.get(corrKey);
    if (!corr) {
      corr = {
        fromChain,
        toChain,
        volumeUsd: 0,
        count: 0,
        instantCount: 0,
        pairCounts: new Map(),
      };
      corridorMap.set(corrKey, corr);
    }
    corr.volumeUsd += amountUsd;
    corr.count += 1;
    if (ord.mode === "INSTANT") corr.instantCount += 1;
    const pairLabel = `${fromMeta.symbol} → ${toSym}`;
    corr.pairCounts.set(pairLabel, (corr.pairCounts.get(pairLabel) || 0) + 1);

    if (recentSwaps.length < 24) {
      recentSwaps.push({
        id: anonymizeSwapId(ord.swapId),
        fromChain,
        toChain,
        fromAsset: fromMeta.symbol,
        toAsset: toSym,
        amountInFormatted: formatCompactHumanAmount(amountNum, fromMeta.symbol),
        amountUsd,
        mode: ord.mode,
        settledAt: ord.createdAt,
        explorerUrl: sanitizePublicExplorerUrl(ord.explorerUrl),
      });
    }
  }

  const roundedTotalVolume = roundUsd(totalVolumeUsd);
  const chains = Array.from(chainMap.values()).map((c) => ({
    ...c,
    inflowUsd: roundUsd(c.inflowUsd),
    outflowUsd: roundUsd(c.outflowUsd),
    totalVolumeUsd: roundUsd(c.totalVolumeUsd),
    poolUsd: roundUsd(c.poolUsd),
  }));

  const corridors: PublicCorridorTelemetry[] = Array.from(corridorMap.entries())
    .map(([id, c]) => {
      let topPair = "";
      let topPairHits = -1;
      for (const [label, hits] of Array.from(c.pairCounts.entries())) {
        if (hits > topPairHits) {
          topPair = label;
          topPairHits = hits;
        }
      }
      const vol = roundUsd(c.volumeUsd);
      return {
        id,
        fromChain: c.fromChain,
        toChain: c.toChain,
        volumeUsd: vol,
        count: c.count,
        instantCount: c.instantCount,
        topPair,
        sharePct:
          roundedTotalVolume > 0
            ? Math.round((vol / roundedTotalVolume) * 1000) / 10
            : settledCount > 0
            ? Math.round((c.count / settledCount) * 1000) / 10
            : 0,
      };
    })
    .sort((a, b) => b.volumeUsd - a.volumeUsd || b.count - a.count)
    .slice(0, 28);

  const activeChains = chains.filter((c) => c.swapCount > 0).length;

  return {
    window: params.window,
    generatedAt: nowMs,
    summary: {
      totalVolumeUsd: roundedTotalVolume,
      settledCount,
      instantPoolSharePct:
        settledCount > 0 ? Math.round((instantCountTotal / settledCount) * 1000) / 10 : 0,
      activeCorridors: corridors.length,
      activeChains,
      poolLiquidityUsd: roundUsd(params.poolTotalUsd || 0),
    },
    chains,
    corridors,
    recentSwaps,
  };
}

async function getPoolSnapshot(): Promise<{
  byChain: Partial<Record<ObservatoryChainId, { usd: number; status: "READY" | "LOW" | "PAUSED" }>>;
  totalUsd: number;
}> {
  if (cachedPoolSnapshot && Date.now() - cachedPoolSnapshot.fetchedAt < POOL_CACHE_TTL_MS) {
    return {
      byChain: cachedPoolSnapshot.byChain,
      totalUsd: cachedPoolSnapshot.totalUsd,
    };
  }
  try {
    const balances = await getLiquidityBalances();
    const byChain: Partial<
      Record<ObservatoryChainId, { usd: number; status: "READY" | "LOW" | "PAUSED" }>
    > = {};
    let totalUsd = 0;
    for (const [assetKey, stat] of Object.entries(balances)) {
      const chainId = POOL_CHAIN_BY_KEY[assetKey];
      if (!chainId || !stat) continue;
      const usd = roundUsd(Number(stat.totalUsd || 0));
      totalUsd += usd;
      const status: "READY" | "LOW" | "PAUSED" = stat.paused
        ? "PAUSED"
        : usd < 1 || !stat.gasHealthy
        ? "LOW"
        : "READY";
      byChain[chainId] = { usd, status };
    }
    cachedPoolSnapshot = { byChain, totalUsd: roundUsd(totalUsd), fetchedAt: Date.now() };
    return { byChain, totalUsd: roundUsd(totalUsd) };
  } catch (err) {
    console.warn("[NetworkTelemetry] Pool snapshot fallback:", err);
    if (cachedPoolSnapshot) {
      return {
        byChain: cachedPoolSnapshot.byChain,
        totalUsd: cachedPoolSnapshot.totalUsd,
      };
    }
    return { byChain: {}, totalUsd: 0 };
  }
}

export async function getLiveNetworkTelemetry(
  rawWindow?: string | null
): Promise<NetworkTelemetryPayload> {
  const windowKey = normalizeTelemetryWindow(rawWindow);
  const cached = telemetryCache.get(windowKey);
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
    return cached.data;
  }

  const nowMs = Date.now();
  const windowMs = WINDOW_MS[windowKey];
  const cutoff = Number.isFinite(windowMs) ? nowMs - windowMs : 0;

  const orders: TelemetryOrderRecord[] = [];
  const symbolsNeeded = new Set<string>();

  try {
    const db = await getMongoDb();
    if (db) {
      const proxyFilter: Record<string, any> = {
        status: "SETTLED",
        ...(cutoff > 0 ? { createdAt: { $gte: cutoff } } : {}),
      };
      const directFilter: Record<string, any> = {
        lastKnownStatus: "SETTLED",
        ...(cutoff > 0 ? { createdAt: { $gte: cutoff } } : {}),
      };

      // Strict privacy-safe projections: NEVER fetch addresses, keys, partner IDs, or fee data
      const [proxyDocs, directDocs] = await Promise.all([
        db
          .collection("proxy_swap_orders")
          .find(proxyFilter, {
            projection: {
              _id: 0,
              swapId: 1,
              chain: 1,
              destinationChain: 1,
              fromAsset: 1,
              toAsset: 1,
              originAssetId: 1,
              totalAmountFormatted: 1,
              totalAmountIn: 1,
              fulfillmentMode: 1,
              destinationTxHash: 1,
              destinationExplorerUrl: 1,
              forwardTxHash: 1,
              createdAt: 1,
            },
          })
          .sort({ createdAt: -1 })
          .limit(MAX_DOCS_PER_COLLECTION)
          .toArray(),
        db
          .collection("direct_swap_orders")
          .find(directFilter, {
            projection: {
              _id: 0,
              swapId: 1,
              originChain: 1,
              destinationChain: 1,
              fromAsset: 1,
              toAsset: 1,
              originAssetId: 1,
              totalAmountFormatted: 1,
              totalAmountIn: 1,
              createdAt: 1,
            },
          })
          .sort({ createdAt: -1 })
          .limit(MAX_DOCS_PER_COLLECTION)
          .toArray(),
      ]);

      for (const doc of proxyDocs as any[]) {
        const fromChain = normalizeChain(doc.chain) || "";
        const toChain = normalizeChain(doc.destinationChain) || "";
        if (!fromChain || !toChain) continue;
        const sym = normalizeSymbol(doc.fromAsset, doc.originAssetId, fromChain).symbol;
        symbolsNeeded.add(sym);

        const safeExplorer =
          sanitizePublicExplorerUrl(doc.destinationExplorerUrl) ||
          (doc.destinationTxHash
            ? sanitizePublicExplorerUrl(getExplorerTxUrl(toChain, String(doc.destinationTxHash)))
            : null) ||
          (doc.forwardTxHash
            ? sanitizePublicExplorerUrl(getExplorerTxUrl(fromChain, String(doc.forwardTxHash)))
            : null);

        orders.push({
          swapId: String(doc.swapId || ""),
          fromChain,
          toChain,
          fromAsset: String(doc.fromAsset || sym),
          toAsset: String(doc.toAsset || "USDC"),
          originAssetId: doc.originAssetId ? String(doc.originAssetId) : undefined,
          totalAmountFormatted: doc.totalAmountFormatted
            ? String(doc.totalAmountFormatted)
            : undefined,
          totalAmountIn: doc.totalAmountIn ? String(doc.totalAmountIn) : undefined,
          mode: doc.fulfillmentMode === "INTERNAL_POOL" ? "INSTANT" : "CROSS_CHAIN",
          createdAt: Number(doc.createdAt || 0),
          explorerUrl: safeExplorer,
        });
      }

      for (const doc of directDocs as any[]) {
        const fromChain = normalizeChain(doc.originChain) || "";
        const toChain = normalizeChain(doc.destinationChain) || "";
        if (!fromChain || !toChain) continue;
        const sym = normalizeSymbol(doc.fromAsset, doc.originAssetId, fromChain).symbol;
        symbolsNeeded.add(sym);

        orders.push({
          swapId: String(doc.swapId || ""),
          fromChain,
          toChain,
          fromAsset: String(doc.fromAsset || sym),
          toAsset: String(doc.toAsset || "USDC"),
          originAssetId: doc.originAssetId ? String(doc.originAssetId) : undefined,
          totalAmountFormatted: doc.totalAmountFormatted
            ? String(doc.totalAmountFormatted)
            : undefined,
          totalAmountIn: doc.totalAmountIn ? String(doc.totalAmountIn) : undefined,
          mode: "CROSS_CHAIN",
          createdAt: Number(doc.createdAt || 0),
          explorerUrl: null,
        });
      }
    }
  } catch (err) {
    console.warn("[NetworkTelemetry] Mongo query warning:", err);
  }

  const pricesBySymbol: Record<string, number> = { USDC: 1, USDT: 1, DAI: 1 };
  const [poolSnap] = await Promise.all([
    getPoolSnapshot(),
    Promise.all(
      Array.from(symbolsNeeded).map(async (sym) => {
        if (sym === "USDC" || sym === "USDT" || sym === "DAI") {
          pricesBySymbol[sym] = 1;
          return;
        }
        try {
          pricesBySymbol[sym] = await getLiveTokenPriceUsd(sym);
        } catch {
          pricesBySymbol[sym] = 0;
        }
      })
    ),
  ]);

  const payload = aggregateNetworkTelemetry({
    window: windowKey,
    orders,
    pricesBySymbol,
    poolByChain: poolSnap.byChain,
    poolTotalUsd: poolSnap.totalUsd,
    nowMs,
  });

  telemetryCache.set(windowKey, { data: payload, fetchedAt: Date.now() });
  return payload;
}
