import { formatUnits } from "viem";
import { normalizeChain, SWAP_ALLOWED_TOKENS } from "@/lib/constants";
import { toPublicAssetId } from "./upstreamAssets";
import { getMongoDb } from "./mongodb";
import { getLiquidityBalances } from "./liquidityWallets";
import { getLiveTokenPriceUsd } from "./priceService";
import { getExplorerTxUrl } from "./proxyForwarder";
import type { ProxySwapOrder } from "./proxySwapStore";
import type { DirectSwapOrder } from "./directSwapStore";

export type LiquiditySnapshotMap = Awaited<ReturnType<typeof getLiquidityBalances>>;

const LIQUIDITY_CACHE_TTL_MS = 15_000;
const DISCORD_TIMEOUT_MS = 4_000;
const LOW_LIQUIDITY_USD_THRESHOLD = 5;
const MAX_MEM_DEDUPE = 2_000;

const notifiedSwapIds = new Set<string>();
let cachedLiquidity: { data: LiquiditySnapshotMap; fetchedAt: number } | null = null;
let inflightLiquidity: Promise<LiquiditySnapshotMap | null> | null = null;
let lastDailySentDayKey: string | null = null;
let lastDailyAttemptAt = 0;
const DAILY_RETRY_COOLDOWN_MS = 5 * 60_000;

export function getConfiguredDiscordWebhookUrl(rawOverride?: string): string | null {
  let raw = (rawOverride ?? process.env.DISCORD_WEBHOOK_URL ?? "").trim();
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    raw = raw.slice(1, -1).trim();
  }
  if (!raw) return null;
  if (
    !raw.startsWith("https://discord.com/api/webhooks/") &&
    !raw.startsWith("https://discordapp.com/api/webhooks/")
  ) {
    return null;
  }
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function rememberNotified(swapId: string): void {
  notifiedSwapIds.add(swapId);
  if (notifiedSwapIds.size > MAX_MEM_DEDUPE) {
    const oldest = notifiedSwapIds.values().next().value;
    if (oldest) notifiedSwapIds.delete(oldest);
  }
}

function truncateAddress(addr?: string | null): string {
  const clean = (addr || "").trim();
  if (clean.length <= 13) return clean || "—";
  return `${clean.slice(0, 6)}...${clean.slice(-4)}`;
}

function resolveTokenMeta(
  assetIdOrSymbol?: string,
  fallbackSymbol?: string,
  chain?: string
): { symbol: string; decimals: number } {
  const pubId = toPublicAssetId(assetIdOrSymbol || "").toLowerCase();
  const byId = SWAP_ALLOWED_TOKENS.find((t) => t.assetId.toLowerCase() === pubId);
  if (byId) return { symbol: byId.symbol.toUpperCase(), decimals: byId.decimals };

  const normChain = normalizeChain(chain) || (chain || "").trim().toLowerCase();
  const candidateRaw = toPublicAssetId(fallbackSymbol || assetIdOrSymbol || "");
  const parts = candidateRaw.split(":");
  let sym = (parts[parts.length - 1] || "").trim().toUpperCase();
  if (!sym || sym.length > 12) sym = "TOKEN";

  const byChainSym = SWAP_ALLOWED_TOKENS.find(
    (t) => t.symbol.toUpperCase() === sym && (!normChain || t.blockchain.toLowerCase() === normChain)
  );
  if (byChainSym) return { symbol: byChainSym.symbol.toUpperCase(), decimals: byChainSym.decimals };

  if (sym.includes("USDC") || sym.includes("USDT")) {
    return { symbol: sym, decimals: normChain === "bsc" ? 18 : 6 };
  }
  if (sym === "SOL" || sym === "WSOL") return { symbol: "SOL", decimals: 9 };
  if (sym === "LTC" || sym === "BTC" || sym === "WBTC") return { symbol: sym, decimals: 8 };
  if (sym === "TRX") return { symbol: "TRX", decimals: 6 };
  return { symbol: sym, decimals: 18 };
}

function atomicToNum(atomic?: string, decimals = 6): number {
  if (!atomic || atomic === "0") return 0;
  const clean = atomic.trim();
  if (!clean) return 0;
  try {
    if (clean.includes(".")) {
      const n = Number.parseFloat(clean);
      return Number.isFinite(n) ? n : 0;
    }
    return Number(formatUnits(BigInt(clean), decimals));
  } catch {
    return 0;
  }
}

function formatTrimmedAmount(raw?: string | null, maxDecimals = 6): string {
  const clean = (raw || "").trim();
  if (!clean) return "—";
  const num = Number(clean);
  if (!Number.isFinite(num)) return clean;
  if (num === 0) return "0";
  return num.toFixed(maxDecimals).replace(/\.?0+$/, "");
}

function sanitizeExplorerUrl(
  rawUrl?: string | null,
  destChain?: string,
  destTxHash?: string | null
): string | null {
  const candidate = (rawUrl || "").trim();
  if (
    candidate.startsWith("https://") &&
    !/near|defuse|1click|oneclick/i.test(candidate)
  ) {
    return candidate;
  }
  if (destChain && destTxHash) {
    const built = getExplorerTxUrl(destChain, destTxHash);
    if (built && built.startsWith("https://") && !/near|defuse|1click|oneclick/i.test(built)) {
      return built;
    }
  }
  return null;
}

export async function getCachedLiquiditySnapshot(
  fetcher: () => Promise<LiquiditySnapshotMap> = getLiquidityBalances,
  nowMs = Date.now()
): Promise<LiquiditySnapshotMap | null> {
  if (cachedLiquidity && nowMs - cachedLiquidity.fetchedAt < LIQUIDITY_CACHE_TTL_MS) {
    return cachedLiquidity.data;
  }
  if (inflightLiquidity) return inflightLiquidity;

  inflightLiquidity = fetcher()
    .then((data) => {
      cachedLiquidity = { data, fetchedAt: Date.now() };
      return data;
    })
    .catch((err) => {
      console.warn("[DiscordNotifier] Liquidity snapshot warning:", err);
      return cachedLiquidity ? cachedLiquidity.data : null;
    })
    .finally(() => {
      inflightLiquidity = null;
    });

  return inflightLiquidity;
}

async function claimDiscordNotification(
  collectionName: "proxy_swap_orders" | "direct_swap_orders",
  swapId: string
): Promise<boolean> {
  const clean = (swapId || "").trim();
  if (!clean || notifiedSwapIds.has(clean)) return false;

  try {
    const db = await getMongoDb();
    if (db) {
      const col = db.collection(collectionName);
      const res = await col.findOneAndUpdate(
        { swapId: clean, discordNotifiedAt: { $exists: false } } as any,
        { $set: { discordNotifiedAt: Date.now() } },
        { returnDocument: "after" }
      );
      const doc = res && typeof res === "object" && "value" in res ? (res as any).value : res;
      if (doc) {
        rememberNotified(clean);
        return true;
      }
      const existing = await col.findOne(
        { swapId: clean } as any,
        { projection: { discordNotifiedAt: 1 } }
      );
      if (existing && (existing as any).discordNotifiedAt) {
        rememberNotified(clean);
        return false;
      }
    }
  } catch (err) {
    console.warn("[DiscordNotifier] Mongo dedupe fallback warning:", err);
  }

  // shortcut: in-memory fallback when order was not persisted in MongoDB, upgrade if multi-region without shared DB
  if (notifiedSwapIds.has(clean)) return false;
  rememberNotified(clean);
  return true;
}

export interface SwapDiscordSummaryInput {
  swapId: string;
  mode: "INTERNAL_POOL" | "SOLVER" | "DIRECT";
  fromSymbol: string;
  toSymbol: string;
  originChain: string;
  destinationChain: string;
  amountInFormatted: string;
  amountOutFormatted: string;
  swapUsd: number;
  zkpayFeeUsd: number;
  partnerFeeUsd: number;
  recipient: string;
  explorerUrl: string | null;
  liquidity: LiquiditySnapshotMap | null;
}

function formatLiquidityField(liquidity: LiquiditySnapshotMap | null): {
  title: string;
  value: string;
  hasWarning: boolean;
} {
  if (!liquidity) {
    return {
      title: "System Pool Liquidity",
      value: "Snapshot temporarily unavailable",
      hasWarning: false,
    };
  }

  const entries: Array<{ label: string; item: LiquiditySnapshotMap[keyof LiquiditySnapshotMap] }> = [
    { label: "LTC", item: liquidity["ltc:LTC"] },
    { label: "SOL", item: liquidity["sol:SOL"] },
    { label: "Polygon USDT", item: liquidity["polygon:USDT"] },
  ];

  let totalAvailUsd = 0;
  let hasWarning = false;
  const lines: string[] = [];

  for (const { label, item } of entries) {
    if (!item || !item.configured) {
      hasWarning = true;
      lines.push(`• **${label}**: Unconfigured`);
      continue;
    }
    totalAvailUsd += Number(item.availableUsd || 0);

    const flags: string[] = [];
    if (item.paused) flags.push("⏸️ PAUSED");
    if (!item.gasHealthy) {
      flags.push("⚠️ LOW GAS");
      hasWarning = true;
    }
    if (Number(item.availableUsd || 0) < LOW_LIQUIDITY_USD_THRESHOLD) {
      flags.push("⚠️ LOW");
      hasWarning = true;
    }
    const badge = flags.length > 0 ? ` ${flags.join(" ")}` : " 🟢";
    const availAmt = formatTrimmedAmount(item.availableFormatted, item.symbol === "USDT" ? 2 : 4);
    const gasAmt = formatTrimmedAmount(item.gasBalanceFormatted, 4);
    lines.push(
      `• **${label}**: ${availAmt} ${item.symbol} ($${Number(item.availableUsd || 0).toFixed(2)} avail) · Gas: ${gasAmt} ${item.gasSymbol}${badge}`
    );
  }

  return {
    title: `System Pool Liquidity ($${totalAvailUsd.toFixed(2)} Avail)`,
    value: lines.join("\n"),
    hasWarning,
  };
}

export function buildSwapSettledDiscordPayload(input: SwapDiscordSummaryInput) {
  const modeLabel =
    input.mode === "INTERNAL_POOL"
      ? "⚡ Internal Pool"
      : input.mode === "DIRECT"
      ? "🔗 Direct Route"
      : "🌐 Solver Route";

  const liqField = formatLiquidityField(input.liquidity);
  const color = liqField.hasWarning
    ? 0xf59e0b
    : input.mode === "INTERNAL_POOL"
    ? 0x10b981
    : 0x3b82f6;

  const origChainLabel = (input.originChain || "").toUpperCase();
  const destChainLabel = (input.destinationChain || "").toUpperCase();
  const inAmt = formatTrimmedAmount(input.amountInFormatted, 6);
  const outAmt = formatTrimmedAmount(input.amountOutFormatted, 6);
  const usdText = input.swapUsd > 0 ? `\n~$${input.swapUsd.toFixed(2)} USD` : "";

  const feeText =
    input.mode === "DIRECT"
      ? "$0.0000 (0% Direct)"
      : input.partnerFeeUsd > 0
      ? `ZkPay: $${input.zkpayFeeUsd.toFixed(4)}\nPartner: $${input.partnerFeeUsd.toFixed(4)}`
      : `ZkPay: $${input.zkpayFeeUsd.toFixed(4)}`;

  const txPart = input.explorerUrl ? ` · [View Payout Tx](${input.explorerUrl})` : "";

  return {
    embeds: [
      {
        title: `✅ Swap Settled — ${input.fromSymbol} → ${input.toSymbol}`,
        color,
        fields: [
          {
            name: "Route & Amount",
            value: `**${inAmt} ${input.fromSymbol}** (${origChainLabel}) → **${outAmt} ${input.toSymbol}** (${destChainLabel})${usdText}`,
            inline: true,
          },
          {
            name: "Fulfillment",
            value: modeLabel,
            inline: true,
          },
          {
            name: "Fees Earned",
            value: feeText,
            inline: true,
          },
          {
            name: "Order & Recipient",
            value: `\`${input.swapId}\` · To \`${truncateAddress(input.recipient)}\`${txPart}`,
            inline: false,
          },
          {
            name: liqField.title,
            value: liqField.value,
            inline: false,
          },
        ],
        footer: {
          text: "ZkPay Settlement & Liquidity Monitor",
        },
        timestamp: new Date().toISOString(),
      },
    ],
  };
}

async function postDiscordWebhook(webhookUrl: string, payload: unknown): Promise<boolean> {
  try {
    const res = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(DISCORD_TIMEOUT_MS),
    });
    if (!res.ok) {
      console.warn(`[DiscordNotifier] Webhook HTTP ${res.status}`);
      return false;
    }
    return true;
  } catch (err) {
    console.warn("[DiscordNotifier] Webhook send warning:", err);
    return false;
  }
}

export async function notifyProxySwapSettledToDiscord(
  order: ProxySwapOrder | null | undefined
): Promise<boolean> {
  try {
    if (!order || order.status !== "SETTLED" || order.discordNotifiedAt) return false;
    const webhookUrl = getConfiguredDiscordWebhookUrl();
    if (!webhookUrl) return false;

    const claimed = await claimDiscordNotification("proxy_swap_orders", order.swapId);
    if (!claimed) return false;

    const originMeta = resolveTokenMeta(order.originAssetId, order.fromAsset, order.chain);
    const destMeta = resolveTokenMeta(
      order.destinationAssetId || order.toAsset,
      order.toAsset,
      order.destinationChain
    );

    const [liquidity, originPriceRaw] = await Promise.all([
      getCachedLiquiditySnapshot(),
      getLiveTokenPriceUsd(originMeta.symbol).catch(() => 0),
    ]);

    const poolOriginPrice =
      originMeta.symbol === "LTC"
        ? liquidity?.["ltc:LTC"]?.priceUsd || 0
        : originMeta.symbol === "SOL"
        ? liquidity?.["sol:SOL"]?.priceUsd || 0
        : originMeta.symbol === "USDT"
        ? 1
        : 0;
    const originPrice = originPriceRaw > 0 ? originPriceRaw : poolOriginPrice;

    const totalInNum =
      Number.parseFloat(order.totalAmountFormatted || "") ||
      atomicToNum(order.totalAmountIn, originMeta.decimals);
    const swapUsd = originPrice > 0 ? totalInNum * originPrice : 0;

    const zkpayOriginFeeNum = order.zkpayFeeAmount
      ? atomicToNum(order.zkpayFeeAmount, originMeta.decimals)
      : Math.max(
          0,
          atomicToNum(order.feeAmount, originMeta.decimals) -
            atomicToNum(order.partnerFeeAmount, originMeta.decimals)
        );
    const payoutFixedFeeUsd = order.payoutFixedFeeAmount
      ? atomicToNum(order.payoutFixedFeeAmount, 6)
      : 0;
    const zkpayFeeUsd = zkpayOriginFeeNum * originPrice + payoutFixedFeeUsd;

    const partnerFeeUsd =
      typeof order.partnerFeeUsd === "number" && order.partnerFeeUsd > 0
        ? order.partnerFeeUsd
        : atomicToNum(order.partnerFeeAmount, originMeta.decimals) * originPrice;

    const txHash = order.destinationTxHash || order.forwardTxHash || null;
    const explorerUrl = sanitizeExplorerUrl(
      order.destinationExplorerUrl,
      order.destinationChain,
      txHash
    );

    const payload = buildSwapSettledDiscordPayload({
      swapId: order.swapId,
      mode: order.fulfillmentMode === "INTERNAL_POOL" ? "INTERNAL_POOL" : "SOLVER",
      fromSymbol: originMeta.symbol,
      toSymbol: destMeta.symbol,
      originChain: normalizeChain(order.chain) || order.chain,
      destinationChain: normalizeChain(order.destinationChain) || order.destinationChain,
      amountInFormatted: order.totalAmountFormatted,
      amountOutFormatted:
        order.settledAmountFormatted || order.expectedAmountOutFormatted || "—",
      swapUsd,
      zkpayFeeUsd,
      partnerFeeUsd,
      recipient: order.recipient,
      explorerUrl,
      liquidity,
    });

    return await postDiscordWebhook(webhookUrl, payload);
  } catch (err) {
    console.warn("[DiscordNotifier] notifyProxySwapSettledToDiscord error:", err);
    return false;
  }
}

export async function notifyDirectSwapSettledToDiscord(
  order: DirectSwapOrder | null | undefined,
  statusInfo?: {
    settledAmount?: string | number | null;
    destinationTxHash?: string | null;
    destinationExplorerUrl?: string | null;
  }
): Promise<boolean> {
  try {
    if (!order || order.discordNotifiedAt) return false;
    const webhookUrl = getConfiguredDiscordWebhookUrl();
    if (!webhookUrl) return false;

    const claimed = await claimDiscordNotification("direct_swap_orders", order.swapId);
    if (!claimed) return false;

    const originMeta = resolveTokenMeta(order.originAssetId, order.fromAsset, order.originChain);
    const destMeta = resolveTokenMeta(order.toAsset, order.toAsset, order.destinationChain);

    const [liquidity, originPrice] = await Promise.all([
      getCachedLiquiditySnapshot(),
      getLiveTokenPriceUsd(originMeta.symbol).catch(() => 0),
    ]);

    const totalInNum =
      Number.parseFloat(order.totalAmountFormatted || "") ||
      atomicToNum(order.totalAmountIn, originMeta.decimals);
    const swapUsd = originPrice > 0 ? totalInNum * originPrice : 0;

    const explorerUrl = sanitizeExplorerUrl(
      statusInfo?.destinationExplorerUrl,
      order.destinationChain,
      statusInfo?.destinationTxHash || null
    );

    const payload = buildSwapSettledDiscordPayload({
      swapId: order.swapId,
      mode: "DIRECT",
      fromSymbol: originMeta.symbol,
      toSymbol: destMeta.symbol,
      originChain: normalizeChain(order.originChain) || order.originChain,
      destinationChain: normalizeChain(order.destinationChain) || order.destinationChain,
      amountInFormatted: order.totalAmountFormatted,
      amountOutFormatted:
        (statusInfo?.settledAmount ? String(statusInfo.settledAmount) : "") ||
        order.estimatedAmountOut ||
        "—",
      swapUsd,
      zkpayFeeUsd: 0,
      partnerFeeUsd: 0,
      recipient: order.recipient,
      explorerUrl,
      liquidity,
    });

    return await postDiscordWebhook(webhookUrl, payload);
  } catch (err) {
    console.warn("[DiscordNotifier] notifyDirectSwapSettledToDiscord error:", err);
    return false;
  }
}

export interface DailyReviewLargestSwap {
  swapId: string;
  mode: "INTERNAL_POOL" | "SOLVER" | "DIRECT";
  fromSymbol: string;
  toSymbol: string;
  amountInFormatted: string;
  amountOutFormatted: string;
  usd: number;
  explorerUrl: string | null;
}

export interface DailyReviewSummaryInput {
  dayKey: string;
  totalVolumeUsd: number;
  poolVolumeUsd: number;
  solverVolumeUsd: number;
  directVolumeUsd: number;
  poolSettled: number;
  solverSettled: number;
  directSettled: number;
  refundedCount: number;
  failedOrReviewCount: number;
  inFlightCount: number;
  totalZkpayFeesUsd: number;
  totalPartnerFeesUsd: number;
  largestSwap: DailyReviewLargestSwap | null;
  topPairs: Array<{ pair: string; volumeUsd: number; count: number }>;
  liquidity: LiquiditySnapshotMap | null;
}

export function buildDailyReviewDiscordPayload(input: DailyReviewSummaryInput) {
  const totalSettled = input.poolSettled + input.solverSettled + input.directSettled;
  const avgSwapUsd = totalSettled > 0 ? input.totalVolumeUsd / totalSettled : 0;
  const attempted = totalSettled + input.refundedCount + input.failedOrReviewCount;
  const fillRatePct = attempted > 0 ? Math.round((totalSettled / attempted) * 1000) / 10 : 100;

  const liqField = formatLiquidityField(input.liquidity);
  const hasIssue = liqField.hasWarning || input.failedOrReviewCount > 0;
  const color = hasIssue ? 0xf59e0b : 0x6366f1;

  let largestText = "No settled swaps in the last 24 hours";
  if (input.largestSwap) {
    const ls = input.largestSwap;
    const modeTag =
      ls.mode === "INTERNAL_POOL" ? "⚡ Pool" : ls.mode === "DIRECT" ? "🔗 Direct" : "🌐 Solver";
    const inAmt = formatTrimmedAmount(ls.amountInFormatted, 6);
    const outAmt = formatTrimmedAmount(ls.amountOutFormatted, 6);
    const txPart = ls.explorerUrl ? ` · [Tx](${ls.explorerUrl})` : "";
    largestText = `**${inAmt} ${ls.fromSymbol} → ${outAmt} ${ls.toSymbol}** (~$${ls.usd.toFixed(2)}) · ${modeTag} · \`${ls.swapId}\`${txPart}`;
  }

  const topPairsText =
    input.topPairs.length > 0
      ? input.topPairs
          .slice(0, 3)
          .map(
            (p, idx) =>
              `${idx + 1}. **${p.pair}** — $${p.volumeUsd.toFixed(2)} (${p.count} ${p.count === 1 ? "swap" : "swaps"})`
          )
          .join("\n")
      : "No pair activity in the last 24 hours";

  const healthTail = [
    `✅ ${fillRatePct}% fill`,
    `↩️ ${input.refundedCount} refund`,
    ...(input.inFlightCount > 0 ? [`⏳ ${input.inFlightCount} active`] : []),
    ...(input.failedOrReviewCount > 0 ? [`⚠️ ${input.failedOrReviewCount} issue`] : []),
  ].join(" · ");

  return {
    embeds: [
      {
        title: `📊 ZkPay Daily 24h Review — ${input.dayKey}`,
        color,
        fields: [
          {
            name: "24h Settled Volume",
            value: `**$${input.totalVolumeUsd.toFixed(2)}**\n${totalSettled} ${totalSettled === 1 ? "swap" : "swaps"} · Avg $${avgSwapUsd.toFixed(2)}`,
            inline: true,
          },
          {
            name: "24h Fees Earned",
            value: `**ZkPay: $${input.totalZkpayFeesUsd.toFixed(4)}**\nPartner: $${input.totalPartnerFeesUsd.toFixed(4)}`,
            inline: true,
          },
          {
            name: "Routes & Reliability",
            value: `⚡ Pool: ${input.poolSettled} ($${input.poolVolumeUsd.toFixed(2)})\n🌐 Solver: ${input.solverSettled} · 🔗 Direct: ${input.directSettled}\n${healthTail}`,
            inline: true,
          },
          {
            name: "🏆 Largest Transaction (24h)",
            value: largestText,
            inline: false,
          },
          {
            name: "🔥 Top Pairs (24h)",
            value: topPairsText,
            inline: false,
          },
          {
            name: liqField.title,
            value: liqField.value,
            inline: false,
          },
        ],
        footer: {
          text: "ZkPay Daily 24h Digest · Auto-sent daily at 00:00 UTC (05:30 IST)",
        },
        timestamp: new Date().toISOString(),
      },
    ],
  };
}

export async function maybeSendDailyDiscordReview(nowMs = Date.now()): Promise<boolean> {
  try {
    const webhookUrl = getConfiguredDiscordWebhookUrl();
    if (!webhookUrl) return false;

    const dayKey = new Date(nowMs).toISOString().slice(0, 10);
    if (lastDailySentDayKey === dayKey) return false;
    if (lastDailyAttemptAt > 0 && nowMs - lastDailyAttemptAt < DAILY_RETRY_COOLDOWN_MS) {
      return false;
    }

    const db = await getMongoDb();
    if (!db) return false;

    const reportCol = db.collection("discord_daily_reports");
    const existing = await reportCol.findOne({ _id: dayKey as any });
    if (existing && (existing as any).status === "SENT") {
      lastDailySentDayKey = dayKey;
      return false;
    }

    lastDailyAttemptAt = nowMs;
    try {
      await reportCol.findOneAndUpdate(
        {
          _id: dayKey as any,
          status: { $ne: "SENT" },
          claimedAt: { $lte: nowMs - 120_000 },
        } as any,
        {
          $set: {
            status: "SENDING",
            claimedAt: nowMs,
          },
        },
        { upsert: true }
      );
    } catch (lockErr: any) {
      if (lockErr?.code === 11000) return false;
      throw lockErr;
    }

    const sinceMs = nowMs - 24 * 60 * 60 * 1000;
    const [proxyOrders, directOrders, liquidity] = await Promise.all([
      db
        .collection<ProxySwapOrder>("proxy_swap_orders")
        .find({ createdAt: { $gte: sinceMs } } as any, { projection: { encryptedPrivateKey: 0 } as any })
        .toArray(),
      db
        .collection<DirectSwapOrder>("direct_swap_orders")
        .find({ createdAt: { $gte: sinceMs } } as any)
        .toArray()
        .catch((): DirectSwapOrder[] => []),
      getCachedLiquiditySnapshot(),
    ]);

    const symbolsNeeded = new Set<string>();
    for (const o of proxyOrders) {
      if (o.status === "SETTLED") {
        symbolsNeeded.add(resolveTokenMeta(o.originAssetId, o.fromAsset, o.chain).symbol);
      }
    }
    for (const d of directOrders) {
      if (d.lastKnownStatus === "SETTLED") {
        symbolsNeeded.add(resolveTokenMeta(d.originAssetId, d.fromAsset, d.originChain).symbol);
      }
    }

    const prices: Record<string, number> = {
      USDC: 1,
      USDT: 1,
      DAI: 1,
      LTC: liquidity?.["ltc:LTC"]?.priceUsd || 0,
      SOL: liquidity?.["sol:SOL"]?.priceUsd || 0,
    };
    await Promise.all(
      Array.from(symbolsNeeded).map(async (sym) => {
        const live = await getLiveTokenPriceUsd(sym).catch(() => 0);
        if (live > 0) prices[sym] = live;
      })
    );

    let totalVolumeUsd = 0;
    let poolVolumeUsd = 0;
    let solverVolumeUsd = 0;
    let directVolumeUsd = 0;
    let poolSettled = 0;
    let solverSettled = 0;
    let directSettled = 0;
    let refundedCount = 0;
    let failedOrReviewCount = 0;
    let inFlightCount = 0;
    let totalZkpayFeesUsd = 0;
    let totalPartnerFeesUsd = 0;
    let largestSwap: DailyReviewLargestSwap | null = null;
    const pairMap = new Map<string, { pair: string; volumeUsd: number; count: number }>();

    const recordPair = (pair: string, usd: number) => {
      const cur = pairMap.get(pair) || { pair, volumeUsd: 0, count: 0 };
      cur.volumeUsd += usd;
      cur.count += 1;
      pairMap.set(pair, cur);
    };

    for (const o of proxyOrders) {
      if (o.status === "SETTLED") {
        const originMeta = resolveTokenMeta(o.originAssetId, o.fromAsset, o.chain);
        const destMeta = resolveTokenMeta(
          o.destinationAssetId || o.toAsset,
          o.toAsset,
          o.destinationChain
        );
        const originPrice = prices[originMeta.symbol] || 0;
        const totalInNum =
          Number.parseFloat(o.totalAmountFormatted || "") ||
          atomicToNum(o.totalAmountIn, originMeta.decimals);
        const swapUsd = originPrice > 0 ? totalInNum * originPrice : 0;

        const zkpayOriginFeeNum = o.zkpayFeeAmount
          ? atomicToNum(o.zkpayFeeAmount, originMeta.decimals)
          : Math.max(
              0,
              atomicToNum(o.feeAmount, originMeta.decimals) -
                atomicToNum(o.partnerFeeAmount, originMeta.decimals)
            );
        const payoutFixedFeeUsd = o.payoutFixedFeeAmount
          ? atomicToNum(o.payoutFixedFeeAmount, 6)
          : 0;
        const zkpayFeeUsd = zkpayOriginFeeNum * originPrice + payoutFixedFeeUsd;
        const partnerFeeUsd =
          typeof o.partnerFeeUsd === "number" && o.partnerFeeUsd > 0
            ? o.partnerFeeUsd
            : atomicToNum(o.partnerFeeAmount, originMeta.decimals) * originPrice;

        const isPool = o.fulfillmentMode === "INTERNAL_POOL";
        totalVolumeUsd += swapUsd;
        totalZkpayFeesUsd += zkpayFeeUsd;
        totalPartnerFeesUsd += partnerFeeUsd;
        if (isPool) {
          poolSettled++;
          poolVolumeUsd += swapUsd;
        } else {
          solverSettled++;
          solverVolumeUsd += swapUsd;
        }

        const pairKey = `${originMeta.symbol} → ${destMeta.symbol}`;
        recordPair(pairKey, swapUsd);

        if (!largestSwap || swapUsd > largestSwap.usd) {
          largestSwap = {
            swapId: o.swapId,
            mode: isPool ? "INTERNAL_POOL" : "SOLVER",
            fromSymbol: originMeta.symbol,
            toSymbol: destMeta.symbol,
            amountInFormatted: o.totalAmountFormatted,
            amountOutFormatted: o.settledAmountFormatted || o.expectedAmountOutFormatted || "—",
            usd: swapUsd,
            explorerUrl: sanitizeExplorerUrl(
              o.destinationExplorerUrl,
              o.destinationChain,
              o.destinationTxHash || o.forwardTxHash || null
            ),
          };
        }
      } else if (o.status === "REFUNDED" || o.status === "RECOVERED") {
        refundedCount++;
      } else if (
        o.status === "FAILED" ||
        o.status === "NEEDS_MANUAL_REVIEW" ||
        o.status === "REFUND_PENDING"
      ) {
        failedOrReviewCount++;
      } else if (
        o.status === "DETECTED" ||
        o.status === "PAYING_OUT" ||
        o.status === "FORWARDING" ||
        o.status === "FORWARDED" ||
        o.status === "REFUNDING"
      ) {
        inFlightCount++;
      }
    }

    for (const d of directOrders) {
      if (d.lastKnownStatus === "SETTLED") {
        const originMeta = resolveTokenMeta(d.originAssetId, d.fromAsset, d.originChain);
        const destMeta = resolveTokenMeta(d.toAsset, d.toAsset, d.destinationChain);
        const originPrice = prices[originMeta.symbol] || 0;
        const totalInNum =
          Number.parseFloat(d.totalAmountFormatted || "") ||
          atomicToNum(d.totalAmountIn, originMeta.decimals);
        const swapUsd = originPrice > 0 ? totalInNum * originPrice : 0;

        directSettled++;
        directVolumeUsd += swapUsd;
        totalVolumeUsd += swapUsd;
        recordPair(`${originMeta.symbol} → ${destMeta.symbol}`, swapUsd);

        if (!largestSwap || swapUsd > largestSwap.usd) {
          largestSwap = {
            swapId: d.swapId,
            mode: "DIRECT",
            fromSymbol: originMeta.symbol,
            toSymbol: destMeta.symbol,
            amountInFormatted: d.totalAmountFormatted,
            amountOutFormatted: d.estimatedAmountOut || "—",
            usd: swapUsd,
            explorerUrl: null,
          };
        }
      } else if (d.lastKnownStatus === "REFUNDED") {
        refundedCount++;
      } else if (d.lastKnownStatus === "FAILED") {
        failedOrReviewCount++;
      }
    }

    const topPairs = Array.from(pairMap.values()).sort((a, b) => b.volumeUsd - a.volumeUsd);
    const payload = buildDailyReviewDiscordPayload({
      dayKey,
      totalVolumeUsd,
      poolVolumeUsd,
      solverVolumeUsd,
      directVolumeUsd,
      poolSettled,
      solverSettled,
      directSettled,
      refundedCount,
      failedOrReviewCount,
      inFlightCount,
      totalZkpayFeesUsd,
      totalPartnerFeesUsd,
      largestSwap,
      topPairs,
      liquidity,
    });

    const sent = await postDiscordWebhook(webhookUrl, payload);
    if (sent) {
      lastDailySentDayKey = dayKey;
      await reportCol
        .updateOne({ _id: dayKey as any }, { $set: { status: "SENT", sentAt: Date.now() } })
        .catch(() => {});
      return true;
    }

    await reportCol.deleteOne({ _id: dayKey as any }).catch(() => {});
    return false;
  } catch (err) {
    console.warn("[DiscordNotifier] maybeSendDailyDiscordReview error:", err);
    return false;
  }
}

export function __resetDiscordNotifierTestState(): void {
  notifiedSwapIds.clear();
  cachedLiquidity = null;
  inflightLiquidity = null;
  lastDailySentDayKey = null;
  lastDailyAttemptAt = 0;
}
