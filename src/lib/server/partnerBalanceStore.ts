import crypto from "crypto";
import { getMongoDb, isMongoConfigured } from "./mongodb";
import { type ProxySwapOrder, updateProxySwapOrder } from "./proxySwapStore";
import { calculateTokenUsdValue, getLiveTokenPriceUsd } from "./priceService";
import { getApiKeyById, listApiKeysForUser, findUserIdByWalletAddress } from "./apiKeysStore";
import { buildOneClickHeaders } from "./rpcConfig";
import { SWAP_ALLOWED_TOKENS } from "@/lib/constants";
import { toPublicAssetId } from "./upstreamAssets";

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export const MIN_PAYOUT_AMOUNT_USD = 1.0;

export interface SupportedPayoutOption {
  id: "ltc" | "sol" | "usdt-polygon" | "usdc-base";
  asset: string;
  chain: string;
  label: string;
}

export const SUPPORTED_PAYOUT_OPTIONS: SupportedPayoutOption[] = [
  { id: "usdc-base", asset: "USDC", chain: "Base", label: "USDC (Base)" },
  { id: "usdt-polygon", asset: "USDT", chain: "Polygon", label: "USDT (Polygon)" },
  { id: "sol", asset: "SOL", chain: "Solana", label: "SOL (Solana)" },
  { id: "ltc", asset: "LTC", chain: "Litecoin", label: "LTC (Litecoin)" },
];

export interface PartnerBalanceRecord {
  userId: string;
  availableBalanceUsd: number;
  pendingPayoutUsd: number;
  totalEarnedUsd: number;
  totalWithdrawnUsd: number;
  settledSwapsCount: number;
  tokenBalances?: Record<string, number>;
  updatedAt: number;
}

export interface PartnerFeeCreditRecord {
  id: string;
  partnerUserId: string;
  apiKeyId: string | null;
  swapId: string;
  chain: string;
  fromAsset: string;
  tokenAmount: string;
  humanTokenAmount: string;
  usdRate: number;
  feeUsd: number;
  settledAt: number;
}

export interface PartnerPayoutRequest {
  id: string;
  partnerUserId: string;
  partnerWalletAddress?: string;
  amountUsd: number;
  payoutOption: "ltc" | "sol" | "usdt-polygon" | "usdc-base";
  targetAsset: string;
  targetChain: string;
  destinationAddress: string;
  status: "PENDING" | "PROCESSING" | "COMPLETED" | "REJECTED";
  txHash?: string;
  adminNote?: string;
  deductedTokens?: Record<string, number>;
  autoPayout?: boolean;
  autoPayoutMode?: "DIRECT" | "CROSS_ASSET_SWAP";
  autoPayoutNote?: string;
  broadcastAt?: number;
  sourceAssetKey?: "ltc:LTC" | "sol:SOL" | "polygon:USDT";
  sourceAmountAtomic?: string;
  sourceTxHash?: string;
  sourceBroadcastAt?: number;
  swapDepositAddress?: string;
  swapExpiresAt?: number;
  createdAt: number;
  processedAt?: number;
  processedBy?: string;
}

function validateAddressForOption(
  option: "ltc" | "sol" | "usdt-polygon" | "usdc-base",
  address: string
): { valid: boolean; error?: string } {
  const clean = (address || "").trim();
  if (!clean) return { valid: false, error: "Destination address cannot be empty." };

  if (option === "usdc-base" || option === "usdt-polygon") {
    const isEvm = /^0x[a-fA-F0-9]{40}$/.test(clean);
    if (!isEvm) return { valid: false, error: "Must be a valid 42-character EVM address (0x...)." };
    return { valid: true };
  }

  if (option === "sol") {
    const isSol = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(clean);
    if (!isSol) return { valid: false, error: "Must be a valid Solana Base58 address (32-44 characters)." };
    return { valid: true };
  }

  if (option === "ltc") {
    const isLtc = /^(L|M|ltc1)[a-km-zA-HJ-NP-Z1-9]{26,45}$/.test(clean);
    if (!isLtc) return { valid: false, error: "Must be a valid Litecoin address (starts with L, M, or ltc1)." };
    return { valid: true };
  }

  return { valid: false, error: "Unsupported payout option." };
}

function resolveOrderAssetMeta(order: { fromAsset?: string; originAssetId?: string }): { symbol: string; decimals: number } {
  const pubOriginId = toPublicAssetId(order.originAssetId || "").toLowerCase();
  const match = SWAP_ALLOWED_TOKENS.find(
    (t) => t.assetId.toLowerCase() === pubOriginId
  );
  if (match) {
    return { symbol: match.symbol.toUpperCase(), decimals: match.decimals };
  }
  let sym = (order.fromAsset || "").toUpperCase();
  if (sym === "BASE" || sym === "ARB") sym = "ETH";
  else if (sym === "BSC") sym = "BNB";
  else if (sym === "POLYGON") sym = "POL";
  else if (sym === "V2_1") {
    sym = order.originAssetId?.includes("3hpYoaLtt8MP1Z2GH1U473DMRKgr") ? "USDT" : "USDC";
  }
  return { symbol: sym || "USDC", decimals: getDecimalsForAsset(sym) };
}

function getDecimalsForAsset(symbol?: string): number {
  const sym = (symbol || "").toUpperCase();
  if (sym.includes("USDC") || sym.includes("USDT") || sym === "V2_1") return 6;
  if (sym.includes("SOL")) return 9;
  if (sym.includes("BTC") || sym.includes("WBTC") || sym.includes("LTC")) return 8;
  return 18;
}

// In-memory fallback if MongoDB is briefly offline
const memoryBalances = new Map<string, PartnerBalanceRecord>();
const memoryCredits = new Map<string, PartnerFeeCreditRecord>();
const memoryPayouts = new Map<string, PartnerPayoutRequest>();

function round4(n: number): number {
  return Math.max(0, Math.round((Number(n) || 0) * 10000) / 10000);
}

function sanitizeSymbolKey(sym?: string): string {
  const clean = (sym || "").trim().toUpperCase().replace(/[^A-Z0-9_]/g, "");
  return clean || "USDC";
}

/**
 * Pure live-price evaluator for a PartnerBalanceRecord.
 * Values unwithdrawn `tokenBalances` at `livePrices` so partner USD liability moves with the coins actually held.
 */
export function evaluatePartnerBalanceWithPrices(
  record: PartnerBalanceRecord,
  livePrices: Record<string, number>,
  fallbackRates?: Record<string, number>
): PartnerBalanceRecord {
  const pendingUsd = round4(record.pendingPayoutUsd || 0);
  const withdrawnUsd = round4(record.totalWithdrawnUsd || 0);

  if (!record.tokenBalances || Object.keys(record.tokenBalances).length === 0) {
    const avail = round4(record.availableBalanceUsd || 0);
    return {
      ...record,
      availableBalanceUsd: avail,
      pendingPayoutUsd: pendingUsd,
      totalEarnedUsd: round4(Math.max(record.totalEarnedUsd || 0, avail + pendingUsd + withdrawnUsd)),
      totalWithdrawnUsd: withdrawnUsd,
      settledSwapsCount: record.settledSwapsCount || 0,
      updatedAt: record.updatedAt || Date.now(),
    };
  }

  let liveAvailUsd = 0;
  const cleanTokenBalances: Record<string, number> = {};
  for (const [rawSym, rawAmt] of Object.entries(record.tokenBalances)) {
    const sym = sanitizeSymbolKey(rawSym);
    const amt = Number(rawAmt) || 0;
    if (amt <= 1e-12) {
      cleanTokenBalances[sym] = 0;
      continue;
    }
    cleanTokenBalances[sym] = amt;
    const isStable = sym === "USDC" || sym === "USDT" || sym === "DAI";
    const liveP = isStable ? 1 : Number(livePrices[sym] || 0);
    const fallbackP = Number(fallbackRates?.[sym] || 0);
    const price = liveP > 0 ? liveP : fallbackP;
    liveAvailUsd += amt * price;
  }

  const availRounded = round4(liveAvailUsd);
  const totalEarnedRounded = round4(availRounded + pendingUsd + withdrawnUsd);

  return {
    ...record,
    tokenBalances: cleanTokenBalances,
    availableBalanceUsd: availRounded,
    pendingPayoutUsd: pendingUsd,
    totalEarnedUsd: totalEarnedRounded,
    totalWithdrawnUsd: withdrawnUsd,
    settledSwapsCount: record.settledSwapsCount || 0,
    updatedAt: record.updatedAt || Date.now(),
  };
}

/**
 * One-time lazy migration for pre-existing partner_balances docs that predated `tokenBalances`:
 * reconstructs remaining coin balances from `partner_fee_credits` scaled by unwithdrawn share.
 */
export async function hydratePartnerTokenBalancesIfMissing<T extends PartnerBalanceRecord>(
  db: NonNullable<Awaited<ReturnType<typeof getMongoDb>>>,
  record: T
): Promise<T> {
  if (record.tokenBalances && typeof record.tokenBalances === "object") {
    return record;
  }
  const credits = (await db
    .collection<PartnerFeeCreditRecord>("partner_fee_credits")
    .find({ partnerUserId: record.userId } as any)
    .toArray()
    .catch((): PartnerFeeCreditRecord[] => [])) as PartnerFeeCreditRecord[];

  const creditSums: Record<string, number> = {};
  for (const c of credits) {
    const sym = sanitizeSymbolKey(c.fromAsset);
    const amt = Number.parseFloat(c.humanTokenAmount || "0");
    if (Number.isFinite(amt) && amt > 0) {
      creditSums[sym] = (creditSums[sym] || 0) + amt;
    }
  }

  const availOld = Math.max(0, Number(record.availableBalanceUsd || 0));
  const earnedOld = Math.max(0, Number(record.totalEarnedUsd || 0));
  const lockedOrPaid = Math.max(0, Number(record.pendingPayoutUsd || 0) + Number(record.totalWithdrawnUsd || 0));

  const tokenBalances: Record<string, number> = {};
  if (Object.keys(creditSums).length > 0) {
    const remainRatio =
      lockedOrPaid <= 1e-6
        ? 1
        : earnedOld > 0
        ? Math.min(1, Math.max(0, availOld / earnedOld))
        : 0;
    for (const [sym, totalTok] of Object.entries(creditSums)) {
      tokenBalances[sym] = totalTok * remainRatio;
    }
  } else if (availOld > 0) {
    tokenBalances.USDC = availOld;
  }

  await db
    .collection("partner_balances")
    .updateOne(
      { userId: record.userId, tokenBalances: { $exists: false } },
      { $set: { tokenBalances } }
    )
    .catch(() => {});

  return { ...record, tokenBalances };
}

async function fetchLiveAndFallbackPricesForPartner(
  db: Awaited<ReturnType<typeof getMongoDb>>,
  userId: string,
  symbols: string[]
): Promise<{ livePrices: Record<string, number>; fallbackRates: Record<string, number> }> {
  const unique = Array.from(new Set(symbols.map(sanitizeSymbolKey).filter(Boolean)));
  const livePrices: Record<string, number> = { USDC: 1, USDT: 1, DAI: 1 };
  const fallbackRates: Record<string, number> = { USDC: 1, USDT: 1, DAI: 1 };

  await Promise.all(
    unique.map(async (sym) => {
      if (sym === "USDC" || sym === "USDT" || sym === "DAI") return;
      const p = await getLiveTokenPriceUsd(sym).catch(() => 0);
      if (p > 0) livePrices[sym] = p;
    })
  );

  const missing = unique.filter((s) => !(livePrices[s] > 0));
  if (missing.length > 0 && db) {
    const recentCredits = (await db
      .collection<PartnerFeeCreditRecord>("partner_fee_credits")
      .find({ partnerUserId: userId, fromAsset: { $in: missing } } as any)
      .sort({ settledAt: -1 })
      .limit(20)
      .toArray()
      .catch((): PartnerFeeCreditRecord[] => [])) as PartnerFeeCreditRecord[];
    for (const c of recentCredits) {
      const sym = sanitizeSymbolKey(c.fromAsset);
      if (!fallbackRates[sym] && Number(c.usdRate) > 0) {
        fallbackRates[sym] = Number(c.usdRate);
      }
    }
  }

  return { livePrices, fallbackRates };
}

/**
 * Scans all proxy swap orders belonging to `userId` (or any of `userId`'s API keys)
 * that have not yet been credited:
 * - If status === "SETTLED", immediately credits the partner's 50% USD fee share.
 * - If status === "FORWARDED", checks upstream NEAR Intents status and, if settled,
 *   marks the order "SETTLED" and credits the partner immediately.
 */
export async function reconcilePartnerSwaps(userId: string): Promise<void> {
  try {
    const db = await getMongoDb();
    if (!db) return;

    const userKeys = await listApiKeysForUser(userId);
    const keyIds = userKeys.map((k) => k.id);
    const walletAddrs = Array.from(
      new Set(
        userKeys
          .map((k) => k.walletAddress?.toLowerCase())
          .filter(Boolean) as string[]
      )
    );

    const orConditions: any[] = [{ partnerUserId: userId }];
    if (keyIds.length > 0) {
      orConditions.push({ apiKeyId: { $in: keyIds } });
    }
    if (walletAddrs.length > 0) {
      for (const w of walletAddrs) {
        orConditions.push({ partnerFeeRecipient: new RegExp(`^${escapeRegex(w)}$`, "i") });
      }
    }

    const uncreditedOrders = (await db
      .collection<ProxySwapOrder>("proxy_swap_orders")
      .find({
        $and: [
          { $or: orConditions },
          {
            $or: [
              { status: { $in: ["FORWARDED", "FORWARDING"] } },
              { status: "SETTLED", feeCredited: { $ne: true } },
            ],
          },
        ],
      } as any)
      .sort({ createdAt: -1 })
      .limit(30)
      .toArray()) as ProxySwapOrder[];

    const settledOrders = uncreditedOrders.filter(
      (ord) => ord.status === "SETTLED" && !ord.feeCredited
    );
    for (const ord of settledOrders) {
      if (!ord.partnerUserId) ord.partnerUserId = userId;
      await creditPartnerFeeOnSettlement(ord);
    }

    const forwardedOrders = uncreditedOrders
      .filter(
        (ord) =>
          (ord.status === "FORWARDED" || ord.status === "FORWARDING") &&
          Boolean(ord.solverDepositAddress)
      )
      .slice(0, 6);
    if (forwardedOrders.length > 0) {
      const { reconcileForwardedSolverOrder } = await import("./proxyForwarder");
      const BATCH_SIZE = 2;
      for (let i = 0; i < forwardedOrders.length; i += BATCH_SIZE) {
        const batch = forwardedOrders.slice(i, i + BATCH_SIZE);
        await Promise.all(
          batch.map((ord) => reconcileForwardedSolverOrder(ord, userId).catch(() => ord))
        );
      }
    }
  } catch (err) {
    console.warn("[PartnerBalanceStore] reconcilePartnerSwaps warning:", err);
  }
}

/**
 * Returns the current partner balance (after reconciling any newly settled swaps).
 */
export async function getPartnerBalance(userId: string): Promise<PartnerBalanceRecord> {
  await reconcilePartnerSwaps(userId);

  const defaultRecord: PartnerBalanceRecord = {
    userId,
    availableBalanceUsd: 0,
    pendingPayoutUsd: 0,
    totalEarnedUsd: 0,
    totalWithdrawnUsd: 0,
    settledSwapsCount: 0,
    updatedAt: Date.now(),
  };

  try {
    const db = await getMongoDb();
    if (db) {
      const rawRecord = await db
        .collection<PartnerBalanceRecord>("partner_balances")
        .findOne({ userId } as any);
      if (rawRecord) {
        const record: PartnerBalanceRecord = await hydratePartnerTokenBalancesIfMissing(
          db,
          rawRecord
        );
        const syms = Object.keys(record.tokenBalances || {});
        const { livePrices, fallbackRates } = await fetchLiveAndFallbackPricesForPartner(
          db,
          userId,
          syms
        );
        const evaluated = evaluatePartnerBalanceWithPrices(record, livePrices, fallbackRates);

        if (
          Math.abs((record.availableBalanceUsd || 0) - evaluated.availableBalanceUsd) >= 0.0001 ||
          Math.abs((record.totalEarnedUsd || 0) - evaluated.totalEarnedUsd) >= 0.0001
        ) {
          await db
            .collection("partner_balances")
            .updateOne(
              { userId },
              {
                $set: {
                  availableBalanceUsd: evaluated.availableBalanceUsd,
                  totalEarnedUsd: evaluated.totalEarnedUsd,
                },
              }
            )
            .catch(() => {});
        }
        return {
          userId: evaluated.userId,
          availableBalanceUsd: evaluated.availableBalanceUsd,
          pendingPayoutUsd: evaluated.pendingPayoutUsd,
          totalEarnedUsd: evaluated.totalEarnedUsd,
          totalWithdrawnUsd: evaluated.totalWithdrawnUsd,
          settledSwapsCount: evaluated.settledSwapsCount,
          updatedAt: evaluated.updatedAt,
        };
      }
    }
  } catch (err) {
    console.warn("[PartnerBalanceStore] MongoDB getPartnerBalance warning:", err);
  }

  const mem = memoryBalances.get(userId);
  if (!mem) return defaultRecord;
  const syms = Object.keys(mem.tokenBalances || {});
  const { livePrices, fallbackRates } = await fetchLiveAndFallbackPricesForPartner(null, userId, syms);
  const evaluatedMem = evaluatePartnerBalanceWithPrices(mem, livePrices, fallbackRates);
  return {
    userId: evaluatedMem.userId,
    availableBalanceUsd: evaluatedMem.availableBalanceUsd,
    pendingPayoutUsd: evaluatedMem.pendingPayoutUsd,
    totalEarnedUsd: evaluatedMem.totalEarnedUsd,
    totalWithdrawnUsd: evaluatedMem.totalWithdrawnUsd,
    settledSwapsCount: evaluatedMem.settledSwapsCount,
    updatedAt: evaluatedMem.updatedAt,
  };
}

/**
 * Hook invoked strictly upon swap order settlement to credit the partner's USD balance.
 * Idempotent: guaranteed never to credit the same swap twice.
 */
export async function creditPartnerFeeOnSettlement(order: ProxySwapOrder): Promise<boolean> {
  if (order.feeCredited) {
    return false; // Already credited
  }

  if (order.status !== "SETTLED") {
    return false;
  }

  // Regular in-app / Paylink swaps without an API key must never accrue partner kickbacks
  if (order.source === "app" && !order.apiKeyId) {
    await updateProxySwapOrder(order.swapId, { feeCredited: true }).catch(() => {});
    return false;
  }

  // Guard against any order that was refunded instead of settled
  if (order.error && order.error.toLowerCase().includes("refund")) {
    await updateProxySwapOrder(order.swapId, {
      status: "EXPIRED",
      feeCredited: true,
      feeAmount: "0",
      partnerFeeAmount: "0",
      zkpayFeeAmount: "0",
    }).catch(() => {});
    return false;
  }

  // Verify on-chain fee collection before crediting withdrawable partner USD
  if (order.fulfillmentMode === "INTERNAL_POOL") {
    if (order.sweepStatus !== "SWEPT" || !order.sweepTxHash) {
      return false;
    }
  } else {
    if (!order.feeTxHash || order.feeConfirmedOnChain === false) {
      return false;
    }
  }

  // 1. Identify partner user ID (via partnerUserId, apiKeyId, or partnerFeeRecipient wallet)
  let targetUserId = order.partnerUserId || null;
  if (!targetUserId && order.apiKeyId) {
    const keyRec = await getApiKeyById(order.apiKeyId);
    if (keyRec?.userId) {
      targetUserId = keyRec.userId;
    }
  }
  if (!targetUserId && order.partnerFeeRecipient) {
    targetUserId = await findUserIdByWalletAddress(order.partnerFeeRecipient);
  }

  if (!targetUserId) {
    await updateProxySwapOrder(order.swapId, { feeCredited: true }).catch(() => {});
    return false;
  }

  // 2. Credit strictly the recorded partner fee amount (never fabricate 50% on 0-partner-fee orders)
  let effectivePartnerFeeAtomic = "0";
  try {
    const rawPartnerFee = BigInt(order.partnerFeeAmount || "0");
    if (rawPartnerFee > 0n) {
      effectivePartnerFeeAtomic = rawPartnerFee.toString();
    }
  } catch {
    effectivePartnerFeeAtomic = "0";
  }

  if (!effectivePartnerFeeAtomic || effectivePartnerFeeAtomic === "0") {
    await updateProxySwapOrder(order.swapId, {
      feeCredited: true,
      partnerUserId: targetUserId,
      partnerFeeUsd: 0,
    }).catch(() => {});
    return false;
  }

  // Compute live USD fee amount BEFORE locking feeCredited so we never lock in a $0 / fake price
  const { symbol: canonicalSymbol, decimals } = resolveOrderAssetMeta(order);
  const { humanAmount, pricePerToken, usdValue } = await calculateTokenUsdValue(
    effectivePartnerFeeAtomic,
    canonicalSymbol,
    decimals
  );

  if (pricePerToken <= 0) {
    console.warn(
      `[PartnerBalanceStore] Multi-oracle USD price unavailable for ${canonicalSymbol} on swap ${order.swapId}; will retry on next sweep.`
    );
    return false;
  }

  const strictDb = process.env.NODE_ENV === "production" || isMongoConfigured();
  const db = await getMongoDb();
  if (!db && strictDb) {
    return false;
  }

  // MongoDB atomic lock: lock feeCredited = true so concurrent queries don't double-credit
  if (db) {
    const lockRes = await db.collection("proxy_swap_orders").updateOne(
      { swapId: order.swapId, feeCredited: { $ne: true } },
      {
        $set: {
          fromAsset: canonicalSymbol,
          feeCredited: true,
          feeCreditedAt: Date.now(),
          partnerUserId: targetUserId,
          partnerFeeAmount: effectivePartnerFeeAtomic,
          partnerFeeUsd: usdValue,
        },
      }
    );
    if (lockRes.matchedCount === 0) {
      return false; // Another concurrent call already claimed credit
    }
  }

  console.log(
    `[PartnerBalanceStore] Crediting settled fee for swap ${order.swapId} to partner ${targetUserId}: ${humanAmount} ${canonicalSymbol} @ $${pricePerToken} = $${usdValue} USD`
  );

  const creditId = `cred_${order.swapId}`;
  const creditRecord: PartnerFeeCreditRecord = {
    id: creditId,
    partnerUserId: targetUserId,
    apiKeyId: order.apiKeyId || null,
    swapId: order.swapId,
    chain: order.chain,
    fromAsset: canonicalSymbol,
    tokenAmount: effectivePartnerFeeAtomic,
    humanTokenAmount: humanAmount,
    usdRate: pricePerToken,
    feeUsd: usdValue,
    settledAt: Date.now(),
  };

  // Update order record with exact USD credited
  await updateProxySwapOrder(order.swapId, {
    fromAsset: canonicalSymbol,
    feeCredited: true,
    feeCreditedAt: Date.now(),
    partnerUserId: targetUserId,
    partnerFeeAmount: effectivePartnerFeeAtomic,
    partnerFeeUsd: usdValue,
  }).catch(() => {});

  const safeSymbolKey = sanitizeSymbolKey(canonicalSymbol);
  const humanTokenNum = Math.max(0, Number.parseFloat(humanAmount) || 0);

  if (db) {
    try {
      const existingRec = await db
        .collection<PartnerBalanceRecord>("partner_balances")
        .findOne({ userId: targetUserId } as any);
      if (existingRec && !existingRec.tokenBalances) {
        await hydratePartnerTokenBalancesIfMissing(db, existingRec);
      }

      await db.collection<PartnerFeeCreditRecord>("partner_fee_credits").updateOne(
        { id: creditId } as any,
        { $set: creditRecord },
        { upsert: true }
      );

      await db.collection("partner_balances").updateOne(
        { userId: targetUserId },
        {
          $inc: {
            availableBalanceUsd: usdValue,
            totalEarnedUsd: usdValue,
            settledSwapsCount: 1,
            [`tokenBalances.${safeSymbolKey}`]: humanTokenNum,
          },
          $set: { updatedAt: Date.now() },
        },
        { upsert: true }
      );
      return true;
    } catch (dbErr) {
      console.error("[PartnerBalanceStore] DB credit update error:", dbErr);
    }
  }

  // Memory fallback
  memoryCredits.set(creditId, creditRecord);
  const existing = memoryBalances.get(targetUserId) || {
    userId: targetUserId,
    availableBalanceUsd: 0,
    pendingPayoutUsd: 0,
    totalEarnedUsd: 0,
    totalWithdrawnUsd: 0,
    settledSwapsCount: 0,
    tokenBalances: {},
    updatedAt: Date.now(),
  };
  existing.availableBalanceUsd += usdValue;
  existing.totalEarnedUsd += usdValue;
  existing.settledSwapsCount += 1;
  existing.tokenBalances = existing.tokenBalances || {};
  existing.tokenBalances[safeSymbolKey] = (existing.tokenBalances[safeSymbolKey] || 0) + humanTokenNum;
  existing.updatedAt = Date.now();
  memoryBalances.set(targetUserId, existing);

  return true;
}

/**
 * Partner submits a FULL-BALANCE payout request.
 * Always withdraws 100% of live available balance (ignores any client-supplied partial amount),
 * zeroes all tokenBalances atomically, and allows at most 1 active PENDING/PROCESSING ticket per partner.
 */
export async function requestPartnerPayout(params: {
  userId: string;
  partnerWalletAddress?: string;
  payoutOption: "ltc" | "sol" | "usdt-polygon" | "usdc-base";
  destinationAddress: string;
}): Promise<PartnerPayoutRequest> {
  const { userId, partnerWalletAddress, payoutOption, destinationAddress } = params;

  const opt = SUPPORTED_PAYOUT_OPTIONS.find((o) => o.id === payoutOption);
  if (!opt) {
    throw new Error("Invalid payout option selected. Choose LTC, SOL, USDT (Polygon), or USDC (Base).");
  }

  const cleanDest = destinationAddress.trim();
  const validation = validateAddressForOption(payoutOption, cleanDest);
  if (!validation.valid) {
    throw new Error(validation.error || "Invalid destination address.");
  }

  const strictDb = process.env.NODE_ENV === "production" || isMongoConfigured();
  const db = await getMongoDb();
  if (!db && strictDb) {
    throw new Error("Database temporarily unavailable. Please retry shortly.");
  }

  let roundedAmount = 0;
  let deductedTokens: Record<string, number> = {};

  if (db) {
    const activePendingCount = await db
      .collection("partner_payout_requests")
      .countDocuments({ partnerUserId: userId, status: { $in: ["PENDING", "PROCESSING"] } });
    if (activePendingCount > 0) {
      throw new Error("You already have a withdrawal in progress. Please wait for it to finish.");
    }

    const rawBalRec = await db
      .collection<PartnerBalanceRecord>("partner_balances")
      .findOne({ userId } as any);
    if (!rawBalRec) {
      throw new Error(`Minimum withdrawal is $${MIN_PAYOUT_AMOUNT_USD.toFixed(2)} USD.`);
    }
    const balRec: PartnerBalanceRecord = await hydratePartnerTokenBalancesIfMissing(db, rawBalRec);
    const syms = Object.keys(balRec.tokenBalances || {});
    const { livePrices, fallbackRates } = await fetchLiveAndFallbackPricesForPartner(db, userId, syms);
    const evaluated = evaluatePartnerBalanceWithPrices(balRec, livePrices, fallbackRates);

    roundedAmount = round4(evaluated.availableBalanceUsd);
    if (roundedAmount < MIN_PAYOUT_AMOUNT_USD) {
      throw new Error(`Minimum withdrawal is $${MIN_PAYOUT_AMOUNT_USD.toFixed(2)} USD (available: $${roundedAmount.toFixed(2)}).`);
    }

    const zeroedTokenBalances: Record<string, number> = {};
    const filterGuard: Record<string, any> = { userId };

    for (const [sym, tokAmt] of Object.entries(evaluated.tokenBalances || {})) {
      const cleanSym = sanitizeSymbolKey(sym);
      zeroedTokenBalances[cleanSym] = 0;
      if (tokAmt > 1e-12) {
        deductedTokens[cleanSym] = tokAmt;
        // Guard against concurrent credits/debits changing the token balance mid-request
        filterGuard[`tokenBalances.${cleanSym}`] = { $gte: tokAmt - 1e-9 };
      }
    }

    const updateRes = await db.collection("partner_balances").updateOne(filterGuard, {
      $inc: {
        pendingPayoutUsd: roundedAmount,
      },
      $set: {
        availableBalanceUsd: 0,
        tokenBalances: zeroedTokenBalances,
        totalEarnedUsd: round4(
          (evaluated.pendingPayoutUsd + roundedAmount) + evaluated.totalWithdrawnUsd
        ),
        updatedAt: Date.now(),
      },
    });

    if (updateRes.matchedCount === 0) {
      throw new Error("Balance changed while submitting withdrawal. Please retry.");
    }
  } else {
    const activeMem = Array.from(memoryPayouts.values()).some(
      (p) => p.partnerUserId === userId && (p.status === "PENDING" || p.status === "PROCESSING")
    );
    if (activeMem) {
      throw new Error("You already have a withdrawal in progress. Please wait for it to finish.");
    }
    const memBal = memoryBalances.get(userId);
    if (!memBal) {
      throw new Error(`Minimum withdrawal is $${MIN_PAYOUT_AMOUNT_USD.toFixed(2)} USD.`);
    }
    const syms = Object.keys(memBal.tokenBalances || {});
    const { livePrices, fallbackRates } = await fetchLiveAndFallbackPricesForPartner(null, userId, syms);
    const evaluated = evaluatePartnerBalanceWithPrices(memBal, livePrices, fallbackRates);
    roundedAmount = round4(evaluated.availableBalanceUsd);
    if (roundedAmount < MIN_PAYOUT_AMOUNT_USD) {
      throw new Error(`Minimum withdrawal is $${MIN_PAYOUT_AMOUNT_USD.toFixed(2)} USD.`);
    }
    memBal.tokenBalances = memBal.tokenBalances || {};
    for (const [sym, tokAmt] of Object.entries(evaluated.tokenBalances || {})) {
      const cleanSym = sanitizeSymbolKey(sym);
      if (tokAmt > 1e-12) deductedTokens[cleanSym] = tokAmt;
      memBal.tokenBalances[cleanSym] = 0;
    }
    memBal.availableBalanceUsd = 0;
    memBal.pendingPayoutUsd += roundedAmount;
    memBal.updatedAt = Date.now();
  }

  const payoutId = `payout_${Date.now()}_${crypto.randomBytes(6).toString("hex")}`;
  const ticket: PartnerPayoutRequest = {
    id: payoutId,
    partnerUserId: userId,
    partnerWalletAddress,
    amountUsd: roundedAmount,
    payoutOption,
    targetAsset: opt.asset,
    targetChain: opt.chain,
    destinationAddress: cleanDest,
    status: "PENDING",
    ...(Object.keys(deductedTokens).length > 0 ? { deductedTokens } : {}),
    createdAt: Date.now(),
  };

  if (db) {
    try {
      await db.collection<PartnerPayoutRequest>("partner_payout_requests").insertOne(ticket as any);
    } catch (insertErr) {
      // Compensating rollback of exact deducted tokens if ticket insertion fails
      const rollbackInc: Record<string, number> = {
        availableBalanceUsd: roundedAmount,
        pendingPayoutUsd: -roundedAmount,
      };
      for (const [sym, tokAmt] of Object.entries(deductedTokens)) {
        rollbackInc[`tokenBalances.${sym}`] = tokAmt;
      }
      await db
        .collection("partner_balances")
        .updateOne(
          { userId },
          {
            $inc: rollbackInc,
            $set: { updatedAt: Date.now() },
          }
        )
        .catch(() => {});
      throw insertErr;
    }
  }
  memoryPayouts.set(payoutId, ticket);

  return ticket;
}

/**
 * Returns all payout requests submitted by a partner.
 */
export async function listPartnerPayoutRequests(userId: string): Promise<PartnerPayoutRequest[]> {
  try {
    const db = await getMongoDb();
    if (db) {
      return (await db
        .collection<PartnerPayoutRequest>("partner_payout_requests")
        .find({ partnerUserId: userId } as any)
        .sort({ createdAt: -1 })
        .toArray()) as PartnerPayoutRequest[];
    }
  } catch (err) {
    console.warn("[PartnerBalanceStore] listPartnerPayoutRequests warning:", err);
  }

  return Array.from(memoryPayouts.values())
    .filter((p) => p.partnerUserId === userId)
    .sort((a, b) => b.createdAt - a.createdAt);
}

/**
 * Returns fee credits for a partner.
 */
export async function listPartnerFeeCredits(userId: string, limit = 50): Promise<PartnerFeeCreditRecord[]> {
  let list: PartnerFeeCreditRecord[] = [];
  let db: Awaited<ReturnType<typeof getMongoDb>> = null;
  try {
    db = await getMongoDb();
    if (db) {
      list = (await db
        .collection<PartnerFeeCreditRecord>("partner_fee_credits")
        .find({ partnerUserId: userId } as any)
        .sort({ settledAt: -1 })
        .limit(limit)
        .toArray()) as PartnerFeeCreditRecord[];
    }
  } catch (err) {
    console.warn("[PartnerBalanceStore] listPartnerFeeCredits warning:", err);
  }

  if (list.length === 0 && !db) {
    list = Array.from(memoryCredits.values())
      .filter((c) => c.partnerUserId === userId)
      .sort((a, b) => b.settledAt - a.settledAt)
      .slice(0, limit);
  }

  if (list.length === 0) return list;

  const syms = Array.from(new Set(list.map((c) => sanitizeSymbolKey(c.fromAsset))));
  const { livePrices } = await fetchLiveAndFallbackPricesForPartner(null, userId, syms);

  return list.map((c) => {
    const sym = sanitizeSymbolKey(c.fromAsset);
    const liveP = livePrices[sym];
    const tokNum = Number.parseFloat(c.humanTokenAmount || "0");
    if (liveP > 0 && Number.isFinite(tokNum) && tokNum > 0) {
      return {
        ...c,
        usdRate: liveP,
        feeUsd: round4(tokNum * liveP),
      };
    }
    return c;
  });
}

// ── Admin Payout Operations ──

export async function listAdminPayoutRequests(status?: string): Promise<PartnerPayoutRequest[]> {
  try {
    const db = await getMongoDb();
    if (db) {
      const query: any = {};
      if (status && status !== "ALL") {
        query.status = status;
      }
      return (await db
        .collection<PartnerPayoutRequest>("partner_payout_requests")
        .find(query as any)
        .sort({ createdAt: -1 })
        .toArray()) as PartnerPayoutRequest[];
    }
  } catch (err) {
    console.warn("[PartnerBalanceStore] listAdminPayoutRequests warning:", err);
  }

  const all = Array.from(memoryPayouts.values());
  if (status && status !== "ALL") {
    return all.filter((p) => p.status === status).sort((a, b) => b.createdAt - a.createdAt);
  }
  return all.sort((a, b) => b.createdAt - a.createdAt);
}

export async function completeAdminPayout(
  payoutId: string,
  txHash: string,
  adminIdentifier: string
): Promise<PartnerPayoutRequest> {
  const cleanTx = (txHash || "").trim();
  if (!cleanTx) {
    throw new Error("Transaction hash is required to complete payout.");
  }

  const db = await getMongoDb();
  let ticket: PartnerPayoutRequest | null = null;

  if (db) {
    ticket = (await db.collection<PartnerPayoutRequest>("partner_payout_requests").findOne({ id: payoutId } as any)) as PartnerPayoutRequest | null;
  } else {
    ticket = memoryPayouts.get(payoutId) || null;
  }

  if (!ticket) throw new Error(`Payout request '${payoutId}' not found.`);
  if (ticket.status === "COMPLETED") throw new Error("Payout is already marked completed.");
  if (ticket.status === "REJECTED") throw new Error("Cannot complete a rejected payout.");

  const now = Date.now();
  ticket.status = "COMPLETED";
  ticket.txHash = cleanTx;
  ticket.processedAt = now;
  ticket.processedBy = adminIdentifier;

  if (db) {
    const upd = await db.collection("partner_payout_requests").updateOne(
      { id: payoutId, status: { $in: ["PENDING", "PROCESSING"] } },
      { $set: { status: "COMPLETED", txHash: cleanTx, processedAt: now, processedBy: adminIdentifier } }
    );
    if (upd.matchedCount === 0) {
      throw new Error("Payout was already processed by another request.");
    }

    // Deduct pending and increment totalWithdrawn
    await db.collection("partner_balances").updateOne(
      { userId: ticket.partnerUserId },
      {
        $inc: {
          pendingPayoutUsd: -ticket.amountUsd,
          totalWithdrawnUsd: ticket.amountUsd,
        },
        $set: { updatedAt: now },
      }
    );
  } else {
    memoryPayouts.set(payoutId, ticket);
    const bal = memoryBalances.get(ticket.partnerUserId);
    if (bal) {
      bal.pendingPayoutUsd -= ticket.amountUsd;
      bal.totalWithdrawnUsd += ticket.amountUsd;
      bal.updatedAt = now;
    }
  }

  return ticket;
}

export async function rejectAdminPayout(
  payoutId: string,
  reason: string,
  adminIdentifier: string
): Promise<PartnerPayoutRequest> {
  const cleanReason = (reason || "").trim() || "Rejected by administrator";

  const db = await getMongoDb();
  let ticket: PartnerPayoutRequest | null = null;

  if (db) {
    ticket = (await db.collection<PartnerPayoutRequest>("partner_payout_requests").findOne({ id: payoutId } as any)) as PartnerPayoutRequest | null;
  } else {
    ticket = memoryPayouts.get(payoutId) || null;
  }

  if (!ticket) throw new Error(`Payout request '${payoutId}' not found.`);
  if (ticket.status === "COMPLETED") throw new Error("Cannot reject an already completed payout.");
  if (ticket.status === "REJECTED") throw new Error("Payout is already rejected.");

  const now = Date.now();
  ticket.status = "REJECTED";
  ticket.adminNote = cleanReason;
  ticket.processedAt = now;
  ticket.processedBy = adminIdentifier;

  if (db) {
    const upd = await db.collection("partner_payout_requests").updateOne(
      { id: payoutId, status: { $in: ["PENDING", "PROCESSING"] } },
      { $set: { status: "REJECTED", adminNote: cleanReason, processedAt: now, processedBy: adminIdentifier } }
    );
    if (upd.matchedCount === 0) {
      throw new Error("Payout was already processed by another request.");
    }

    // Refund exact deducted tokens (or USD equivalent on legacy tickets) back to available balance!
    const refundInc: Record<string, number> = {
      pendingPayoutUsd: -ticket.amountUsd,
      availableBalanceUsd: ticket.amountUsd,
    };
    if (ticket.deductedTokens && Object.keys(ticket.deductedTokens).length > 0) {
      for (const [sym, tokAmt] of Object.entries(ticket.deductedTokens)) {
        refundInc[`tokenBalances.${sanitizeSymbolKey(sym)}`] = Number(tokAmt) || 0;
      }
    } else {
      refundInc["tokenBalances.USDC"] = ticket.amountUsd;
    }
    await db.collection("partner_balances").updateOne(
      { userId: ticket.partnerUserId },
      {
        $inc: refundInc,
        $set: { updatedAt: now },
      }
    );
  } else {
    memoryPayouts.set(payoutId, ticket);
    const bal = memoryBalances.get(ticket.partnerUserId);
    if (bal) {
      bal.pendingPayoutUsd -= ticket.amountUsd;
      bal.availableBalanceUsd += ticket.amountUsd;
      bal.tokenBalances = bal.tokenBalances || {};
      if (ticket.deductedTokens && Object.keys(ticket.deductedTokens).length > 0) {
        for (const [sym, tokAmt] of Object.entries(ticket.deductedTokens)) {
          const s = sanitizeSymbolKey(sym);
          bal.tokenBalances[s] = (bal.tokenBalances[s] || 0) + (Number(tokAmt) || 0);
        }
      } else {
        bal.tokenBalances.USDC = (bal.tokenBalances.USDC || 0) + ticket.amountUsd;
      }
      bal.updatedAt = now;
    }
  }

  return ticket;
}

// ── Atomic Auto-Payout State Helpers (Strict Anti-Double-Pay Guards) ──

/**
 * Atomically claims a PENDING payout ticket for automatic execution.
 * Fails if already PROCESSING/COMPLETED/REJECTED or if ANY txHash/sourceTxHash exists.
 */
export async function claimPendingPayoutForAutoExecution(
  payoutId: string
): Promise<PartnerPayoutRequest | null> {
  const db = await getMongoDb();
  const now = Date.now();
  if (db) {
    const res = await db.collection<PartnerPayoutRequest>("partner_payout_requests").findOneAndUpdate(
      {
        id: payoutId,
        status: "PENDING",
        txHash: { $exists: false },
        sourceTxHash: { $exists: false },
      } as any,
      {
        $set: {
          status: "PROCESSING",
          autoPayout: true,
          processedAt: now,
        },
      } as any,
      { returnDocument: "after" }
    );
    const doc = res && typeof res === "object" && "value" in res ? (res as any).value : res;
    if (doc) memoryPayouts.set(payoutId, doc);
    return (doc as PartnerPayoutRequest) || null;
  }

  const mem = memoryPayouts.get(payoutId);
  if (!mem || mem.status !== "PENDING" || mem.txHash || mem.sourceTxHash) return null;
  mem.status = "PROCESSING";
  mem.autoPayout = true;
  mem.processedAt = now;
  return mem;
}

/**
 * Persists swap-fallback quote details BEFORE sending any funds from the alternate hot wallet.
 */
export async function recordPayoutSwapIntent(
  payoutId: string,
  fields: {
    sourceAssetKey: "ltc:LTC" | "sol:SOL" | "polygon:USDT";
    sourceAmountAtomic: string;
    swapDepositAddress: string;
    swapExpiresAt: number;
  }
): Promise<void> {
  const db = await getMongoDb();
  const setFields = {
    autoPayoutMode: "CROSS_ASSET_SWAP" as const,
    sourceAssetKey: fields.sourceAssetKey,
    sourceAmountAtomic: fields.sourceAmountAtomic,
    swapDepositAddress: fields.swapDepositAddress,
    swapExpiresAt: fields.swapExpiresAt,
  };
  if (db) {
    await db
      .collection("partner_payout_requests")
      .updateOne({ id: payoutId, status: "PROCESSING" }, { $set: setFields });
  }
  const mem = memoryPayouts.get(payoutId);
  if (mem && mem.status === "PROCESSING") {
    Object.assign(mem, setFields);
  }
}

/**
 * Immediately persists broadcast txHash (direct payout) or sourceTxHash (swap fallback funding)
 * right after RPC acceptance, before awaiting confirmation — preventing double-spend on crash/timeout.
 */
export async function recordPayoutBroadcast(
  payoutId: string,
  fields:
    | { kind: "DIRECT"; txHash: string }
    | { kind: "SWAP_SOURCE"; sourceTxHash: string }
): Promise<void> {
  const now = Date.now();
  const setFields =
    fields.kind === "DIRECT"
      ? { autoPayoutMode: "DIRECT" as const, txHash: fields.txHash, broadcastAt: now }
      : {
          autoPayoutMode: "CROSS_ASSET_SWAP" as const,
          sourceTxHash: fields.sourceTxHash,
          sourceBroadcastAt: now,
        };

  const db = await getMongoDb();
  if (db) {
    await db
      .collection("partner_payout_requests")
      .updateOne({ id: payoutId, status: "PROCESSING" }, { $set: setFields });
  }
  const mem = memoryPayouts.get(payoutId);
  if (mem && mem.status === "PROCESSING") {
    Object.assign(mem, setFields);
  }
}

/**
 * Releases a PROCESSING ticket back to PENDING for manual admin review ONLY if
 * NO transaction has ever been broadcast (strict point-of-no-return guard).
 */
export async function releaseProcessingPayoutToPending(
  payoutId: string,
  note: string
): Promise<boolean> {
  const cleanNote = (note || "Queued for manual review.").slice(0, 280);
  const db = await getMongoDb();
  if (db) {
    const res = await db.collection("partner_payout_requests").updateOne(
      {
        id: payoutId,
        status: "PROCESSING",
        txHash: { $exists: false },
        sourceTxHash: { $exists: false },
      },
      {
        $set: {
          status: "PENDING",
          autoPayoutNote: cleanNote,
        },
        $unset: {
          swapDepositAddress: "",
          swapExpiresAt: "",
          sourceAssetKey: "",
          sourceAmountAtomic: "",
        },
      }
    );
    if (res.matchedCount > 0) {
      const mem = memoryPayouts.get(payoutId);
      if (mem) {
        mem.status = "PENDING";
        mem.autoPayoutNote = cleanNote;
      }
      return true;
    }
    return false;
  }

  const mem = memoryPayouts.get(payoutId);
  if (!mem || mem.status !== "PROCESSING" || mem.txHash || mem.sourceTxHash) {
    return false;
  }
  mem.status = "PENDING";
  mem.autoPayoutNote = cleanNote;
  delete mem.swapDepositAddress;
  delete mem.swapExpiresAt;
  delete mem.sourceAssetKey;
  delete mem.sourceAmountAtomic;
  return true;
}

/**
 * Lists PROCESSING auto-payout tickets (with broadcast txHash/sourceTxHash) for crash-safe reconciliation.
 */
export async function listProcessingAutoPayouts(): Promise<PartnerPayoutRequest[]> {
  try {
    const db = await getMongoDb();
    if (db) {
      return (await db
        .collection<PartnerPayoutRequest>("partner_payout_requests")
        .find({ status: "PROCESSING", autoPayout: true } as any)
        .sort({ createdAt: 1 })
        .limit(20)
        .toArray()) as PartnerPayoutRequest[];
    }
  } catch (err) {
    console.warn("[PartnerBalanceStore] listProcessingAutoPayouts warning:", err);
  }
  return Array.from(memoryPayouts.values())
    .filter((p) => p.status === "PROCESSING" && p.autoPayout)
    .sort((a, b) => a.createdAt - b.createdAt);
}
