import crypto from "crypto";
import { Buffer } from "buffer";
import { getNowNodesApiKey, getAlchemyApiKey } from "./rpcConfig";
import { getMongoDb } from "./mongodb";

export interface LtcUtxo {
  txid: string;
  vout: number;
  value: bigint; // in satoshis (1 LTC = 100_000_000 satoshis)
  scriptPubKey?: string;
  confirmed?: boolean;
  confirmations?: number;
}

export interface LtcBalanceResult {
  balanceSatoshis: bigint;
  confirmedBalanceSatoshis: bigint;
  unconfirmedBalanceSatoshis: bigint;
  utxos: LtcUtxo[];
  confirmedUtxos: LtcUtxo[];
}

// Standard Litecoin network definition for bitcoinjs-lib
export const LITECOIN_NETWORK = {
  messagePrefix: "\x19Litecoin Signed Message:\n",
  bech32: "ltc",
  bip32: {
    public: 0x019da462,
    private: 0x019d9fee,
  },
  pubKeyHash: 0x30,
  scriptHash: 0x32,
  wif: 0xb0,
};

// Standard Litecoin P2PKH dust relay limit (5,460 satoshis).
export const LTC_DUST_THRESHOLD_SATOSHIS = 5460n;

const DEFAULT_HEADERS = {
  Accept: "application/json",
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
};

const PUBLIC_TREZOR_BLOCKBOOKS = [
  { key: "trezor1", baseUrl: "https://ltc1.trezor.io/api/v2" },
  { key: "trezor2", baseUrl: "https://ltc2.trezor.io/api/v2" },
] as const;

function cleanEnv(val?: string): string | undefined {
  const s = (val || "").trim().replace(/^["']|["']$/g, "").trim();
  return s.length > 0 ? s : undefined;
}

function getTatumApiKey(): string | undefined {
  return cleanEnv(process.env.TATUM_API_KEY) || cleanEnv(process.env.TATUM_KEY);
}

function getBlockchairApiKey(): string | undefined {
  return cleanEnv(process.env.BLOCKCHAIR_API_KEY) || cleanEnv(process.env.BLOCKCHAIR_KEY);
}

function getBlockcypherToken(): string | undefined {
  return cleanEnv(process.env.BLOCKCYPHER_TOKEN) || cleanEnv(process.env.BLOCKCYPHER_API_KEY);
}

function getEsploraBaseUrl(): string {
  return (cleanEnv(process.env.LTC_EXPLORER_API_URL) || "https://litecoinspace.org/api").replace(
    /\/+$/,
    ""
  );
}

// Per-provider rate-limit (HTTP 429) cooldown tracker so rate-limited public endpoints are skipped immediately
const providerCooldownUntil = new Map<string, number>();

function isProviderCooledDown(provider: string): boolean {
  const until = providerCooldownUntil.get(provider) || 0;
  return Date.now() < until;
}

function markProviderRateLimited(provider: string, cooldownMs = 45_000): void {
  providerCooldownUntil.set(provider, Date.now() + cooldownMs);
}

// Immutable raw transaction hex cache (txid -> raw Buffer). Mined/broadcast raw tx bytes never change!
const rawTxHexCache = new Map<string, Buffer>();
const MAX_RAW_TX_CACHE = 500;

function cacheRawTxBuffer(txid: string, buf: Buffer): Buffer {
  const key = txid.trim().toLowerCase();
  if (rawTxHexCache.size >= MAX_RAW_TX_CACHE && !rawTxHexCache.has(key)) {
    const oldest = rawTxHexCache.keys().next().value;
    if (oldest) rawTxHexCache.delete(oldest);
  }
  rawTxHexCache.set(key, buf);
  return buf;
}

// Short-TTL (12s) UTXO cache eliminates duplicate reserve-check + admin + coin-selection calls; busted immediately on payout/sweep
const utxoBalanceCache = new Map<string, { result: LtcBalanceResult; fetchedAt: number }>();
const UTXO_CACHE_TTL_MS = 12_000;

export function invalidateLtcAddressCache(address: string): void {
  const clean = (address || "").trim();
  if (!clean) return;
  utxoBalanceCache.delete(clean);
  utxoBalanceCache.delete(clean.toLowerCase());
}

let cachedLtcTip: { height: number; fetchedAt: number } | null = null;

async function callAlchemyLtcRpc<T = unknown>(
  method: string,
  params: unknown[],
  timeoutMs = 5000
): Promise<T | null> {
  const alchemyKey = getAlchemyApiKey();
  if (!alchemyKey || isProviderCooledDown("alchemy")) return null;
  try {
    const res = await fetch(`https://litecoin-mainnet.g.alchemy.com/v2/${alchemyKey}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: "zkpay-ltc", method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 429) {
      markProviderRateLimited("alchemy", 60_000);
      return null;
    }
    // 401/403 usually means LTC isn't enabled on this Alchemy key; cool down 5m so fallbacks stay fast
    if (res.status === 401 || res.status === 403) {
      markProviderRateLimited("alchemy", 300_000);
      return null;
    }
    if (!res.ok) return null;
    const data = await res.json();
    if (data?.error) return null;
    return (data?.result ?? null) as T | null;
  } catch {
    return null;
  }
}

async function getLtcTipHeight(): Promise<number | null> {
  if (cachedLtcTip && Date.now() - cachedLtcTip.fetchedAt < 30_000) {
    return cachedLtcTip.height;
  }
  const nowNodesKey = getNowNodesApiKey();
  if (nowNodesKey) {
    try {
      const res = await fetch("https://ltcbook.nownodes.io/api/v2", {
        headers: { ...DEFAULT_HEADERS, "api-key": nowNodesKey },
        signal: AbortSignal.timeout(3500),
      });
      if (res.ok) {
        const d = await res.json();
        const h = Number(d?.blockbook?.bestHeight || d?.backend?.blocks || 0);
        if (Number.isFinite(h) && h > 0) {
          cachedLtcTip = { height: h, fetchedAt: Date.now() };
          return h;
        }
      }
    } catch {}
  }

  const alchemyTip = Number(await callAlchemyLtcRpc<number>("getblockcount", [], 3500));
  if (Number.isFinite(alchemyTip) && alchemyTip > 0) {
    cachedLtcTip = { height: alchemyTip, fetchedAt: Date.now() };
    return alchemyTip;
  }

  if (!isProviderCooledDown("esplora")) {
    try {
      const res = await fetch(`${getEsploraBaseUrl()}/blocks/tip/height`, {
        headers: DEFAULT_HEADERS,
        signal: AbortSignal.timeout(3500),
      });
      if (res.status === 429) markProviderRateLimited("esplora");
      if (res.ok) {
        const h = parseInt((await res.text()).trim(), 10);
        if (Number.isFinite(h) && h > 0) {
          cachedLtcTip = { height: h, fetchedAt: Date.now() };
          return h;
        }
      }
    } catch {}
  }
  return cachedLtcTip?.height ?? null;
}

/**
 * Fetches immutable raw transaction bytes for a UTXO input across 5 independent providers with LRU caching:
 * 1. NOWNodes Blockbook (ltcbook.nownodes.io)
 * 2. NOWNodes Litecoin Core JSON-RPC (ltc.nownodes.io getrawtransaction)
 * 3. Tatum Litecoin API v3 (when TATUM_API_KEY set)
 * 4. Blockchair (/litecoin/raw/transaction/{txid})
 * 5. LitecoinSpace / Custom Esplora (/tx/{txid}/hex)
 * 6. BlockCypher (/txs/{txid}?includeHex=true)
 */
export async function fetchLtcRawTxBuffer(txid: string): Promise<Buffer> {
  const cleanId = txid.trim();
  const cached = rawTxHexCache.get(cleanId.toLowerCase());
  if (cached) return cached;

  const nowNodesKey = getNowNodesApiKey();
  const tatumKey = getTatumApiKey();
  const blockchairKey = getBlockchairApiKey();
  const blockcypherToken = getBlockcypherToken();

  // 1. NOWNodes Blockbook (FIXED hostname: ltcbook.nownodes.io)
  if (nowNodesKey) {
    for (const pathSuffix of [`tx-specific/${cleanId}`, `tx/${cleanId}`]) {
      try {
        const res = await fetch(`https://ltcbook.nownodes.io/api/v2/${pathSuffix}`, {
          headers: { ...DEFAULT_HEADERS, "api-key": nowNodesKey },
          signal: AbortSignal.timeout(5000),
        });
        if (res.ok) {
          const d = await res.json();
          if (typeof d?.hex === "string" && /^[0-9a-fA-F]{40,}$/.test(d.hex.trim())) {
            return cacheRawTxBuffer(cleanId, Buffer.from(d.hex.trim(), "hex"));
          }
        }
      } catch {}
    }

    // 1b. NOWNodes Raw Litecoin Core JSON-RPC (ltc.nownodes.io)
    try {
      const rpcRes = await fetch("https://ltc.nownodes.io", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "api-key": nowNodesKey,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "zkpay-rawtx",
          method: "getrawtransaction",
          params: [cleanId, false],
        }),
        signal: AbortSignal.timeout(5000),
      });
      if (rpcRes.ok) {
        const rpcData = await rpcRes.json();
        if (typeof rpcData?.result === "string" && /^[0-9a-fA-F]{40,}$/.test(rpcData.result.trim())) {
          return cacheRawTxBuffer(cleanId, Buffer.from(rpcData.result.trim(), "hex"));
        }
      }
    } catch {}
  }

  // 1c. Alchemy Litecoin JSON-RPC (when ALCHEMY_API_KEY configured & Litecoin Mainnet enabled)
  const alchemyHex = await callAlchemyLtcRpc<string>("getrawtransaction", [cleanId, false], 5000);
  if (typeof alchemyHex === "string" && /^[0-9a-fA-F]{40,}$/.test(alchemyHex.trim())) {
    return cacheRawTxBuffer(cleanId, Buffer.from(alchemyHex.trim(), "hex"));
  }

  // 2. Public Trezor Blockbook cluster (ltc1.trezor.io / ltc2.trezor.io — no API key required)
  for (const bb of PUBLIC_TREZOR_BLOCKBOOKS) {
    if (isProviderCooledDown(bb.key)) continue;
    for (const pathSuffix of [`tx-specific/${cleanId}`, `tx/${cleanId}`]) {
      try {
        const res = await fetch(`${bb.baseUrl}/${pathSuffix}`, {
          headers: DEFAULT_HEADERS,
          signal: AbortSignal.timeout(4500),
        });
        if (res.status === 429 || res.status === 403) {
          markProviderRateLimited(bb.key, 60_000);
          break;
        }
        if (res.ok) {
          const d = await res.json();
          if (typeof d?.hex === "string" && /^[0-9a-fA-F]{40,}$/.test(d.hex.trim())) {
            return cacheRawTxBuffer(cleanId, Buffer.from(d.hex.trim(), "hex"));
          }
        }
      } catch {}
    }
  }

  // 3. LitecoinSpace / Custom Esplora
  if (!isProviderCooledDown("esplora")) {
    try {
      const rawRes = await fetch(`${getEsploraBaseUrl()}/tx/${cleanId}/hex`, {
        headers: DEFAULT_HEADERS,
        signal: AbortSignal.timeout(5000),
      });
      if (rawRes.status === 429 || rawRes.status === 403) markProviderRateLimited("esplora", 45_000);
      if (rawRes.ok) {
        const hex = (await rawRes.text()).trim();
        if (/^[0-9a-fA-F]{40,}$/.test(hex)) {
          return cacheRawTxBuffer(cleanId, Buffer.from(hex, "hex"));
        }
      }
    } catch {}
  }

  // 4. Tatum v3 (if TATUM_API_KEY configured)
  if (tatumKey && !isProviderCooledDown("tatum")) {
    try {
      const res = await fetch(`https://api.tatum.io/v3/litecoin/transaction/${cleanId}`, {
        headers: { ...DEFAULT_HEADERS, "x-api-key": tatumKey },
        signal: AbortSignal.timeout(5000),
      });
      if (res.status === 429) markProviderRateLimited("tatum", 30_000);
      if (res.ok) {
        const d = await res.json();
        if (typeof d?.hex === "string" && /^[0-9a-fA-F]{40,}$/.test(d.hex.trim())) {
          return cacheRawTxBuffer(cleanId, Buffer.from(d.hex.trim(), "hex"));
        }
      }
    } catch {}
  }

  // 5. Blockchair Raw Transaction endpoint
  if (!isProviderCooledDown("blockchair")) {
    try {
      const keyParam = blockchairKey ? `?key=${encodeURIComponent(blockchairKey)}` : "";
      const res = await fetch(
        `https://api.blockchair.com/litecoin/raw/transaction/${cleanId}${keyParam}`,
        { headers: DEFAULT_HEADERS, signal: AbortSignal.timeout(5500) }
      );
      if (res.status === 429 || res.status === 402 || res.status === 403 || res.status === 430) {
        markProviderRateLimited("blockchair", 600_000);
      }
      if (res.ok) {
        const d = await res.json();
        const hex = d?.data?.[cleanId]?.raw_transaction || d?.data?.[cleanId.toLowerCase()]?.raw_transaction;
        if (typeof hex === "string" && /^[0-9a-fA-F]{40,}$/.test(hex.trim())) {
          return cacheRawTxBuffer(cleanId, Buffer.from(hex.trim(), "hex"));
        }
      }
    } catch {}
  }

  // 5. BlockCypher
  if (!isProviderCooledDown("blockcypher")) {
    try {
      const tok = blockcypherToken ? `&token=${encodeURIComponent(blockcypherToken)}` : "";
      const bcRes = await fetch(
        `https://api.blockcypher.com/v1/ltc/main/txs/${cleanId}?includeHex=true${tok}`,
        { headers: DEFAULT_HEADERS, signal: AbortSignal.timeout(5000) }
      );
      if (bcRes.status === 429) markProviderRateLimited("blockcypher", 60_000);
      if (bcRes.ok) {
        const d = await bcRes.json();
        if (typeof d?.hex === "string" && /^[0-9a-fA-F]{40,}$/.test(d.hex.trim())) {
          return cacheRawTxBuffer(cleanId, Buffer.from(d.hex.trim(), "hex"));
        }
      }
    } catch {}
  }

  throw new Error(
    `Unable to fetch raw transaction hex for LTC UTXO ${cleanId} (all LTC providers rate-limited or unavailable).`
  );
}

/**
 * Checks whether an LTC transaction has >= 1 block confirmation across multiple providers.
 */
export async function isLtcTxConfirmed(txid: string): Promise<boolean> {
  const cleanId = (txid || "").trim();
  if (!cleanId) return false;

  const nowNodesKey = getNowNodesApiKey();
  if (nowNodesKey) {
    try {
      const res = await fetch(`https://ltcbook.nownodes.io/api/v2/tx/${cleanId}`, {
        headers: { ...DEFAULT_HEADERS, "api-key": nowNodesKey },
        signal: AbortSignal.timeout(4500),
      });
      if (res.ok) {
        const d = await res.json();
        if (Number(d?.confirmations || 0) >= 1) return true;
      }
    } catch {}
  }

  const alchemyTx = await callAlchemyLtcRpc<{ confirmations?: number }>(
    "getrawtransaction",
    [cleanId, true],
    4500
  );
  if (Number(alchemyTx?.confirmations || 0) >= 1) return true;

  for (const bb of PUBLIC_TREZOR_BLOCKBOOKS) {
    if (isProviderCooledDown(bb.key)) continue;
    try {
      const res = await fetch(`${bb.baseUrl}/tx/${cleanId}`, {
        headers: DEFAULT_HEADERS,
        signal: AbortSignal.timeout(4500),
      });
      if (res.status === 429 || res.status === 403) markProviderRateLimited(bb.key, 60_000);
      if (res.ok) {
        const d = await res.json();
        if (Number(d?.confirmations || 0) >= 1) return true;
      }
    } catch {}
  }

  if (!isProviderCooledDown("esplora")) {
    try {
      const res = await fetch(`${getEsploraBaseUrl()}/tx/${cleanId}`, {
        headers: DEFAULT_HEADERS,
        signal: AbortSignal.timeout(4500),
      });
      if (res.status === 429 || res.status === 403) markProviderRateLimited("esplora", 45_000);
      if (res.ok) {
        const d = await res.json();
        if (d?.status?.confirmed === true) return true;
      }
    } catch {}
  }

  if (!isProviderCooledDown("blockchair")) {
    try {
      const blockchairKey = getBlockchairApiKey();
      const keyParam = blockchairKey ? `?key=${encodeURIComponent(blockchairKey)}` : "";
      const res = await fetch(
        `https://api.blockchair.com/litecoin/dashboards/transaction/${cleanId}${keyParam}`,
        { headers: DEFAULT_HEADERS, signal: AbortSignal.timeout(4500) }
      );
      if (res.status === 429 || res.status === 402 || res.status === 403 || res.status === 430) {
        markProviderRateLimited("blockchair", 600_000);
      }
      if (res.ok) {
        const d = await res.json();
        const blockId = Number(
          d?.data?.[cleanId]?.transaction?.block_id ??
            d?.data?.[cleanId.toLowerCase()]?.transaction?.block_id ??
            -1
        );
        if (blockId > 0) return true;
      }
    } catch {}
  }

  if (!isProviderCooledDown("blockcypher")) {
    try {
      const tok = getBlockcypherToken();
      const qs = tok ? `?token=${encodeURIComponent(tok)}` : "";
      const res = await fetch(`https://api.blockcypher.com/v1/ltc/main/txs/${cleanId}${qs}`, {
        headers: DEFAULT_HEADERS,
        signal: AbortSignal.timeout(4500),
      });
      if (res.status === 429) markProviderRateLimited("blockcypher", 60_000);
      if (res.ok) {
        const d = await res.json();
        if (Number(d?.confirmations || 0) >= 1) return true;
      }
    } catch {}
  }

  return false;
}

/**
 * Queries LTC address balance and UTXOs across authenticated NOWNodes Blockbook (ltcbook.nownodes.io),
 * Blockchair, LitecoinSpace/Esplora, and BlockCypher, with a 4s burst cache.
 * Throws if every provider fails so callers never treat an indexer outage as a zero balance.
 */
export async function getLtcBalanceAndUtxos(address: string): Promise<LtcBalanceResult> {
  const cleanAddr = address.trim();
  const cached = utxoBalanceCache.get(cleanAddr);
  if (cached && Date.now() - cached.fetchedAt < UTXO_CACHE_TTL_MS) {
    return cached.result;
  }

  const storeAndReturn = (res: LtcBalanceResult): LtcBalanceResult => {
    if (utxoBalanceCache.size >= 200) {
      const oldest = utxoBalanceCache.keys().next().value;
      if (oldest) utxoBalanceCache.delete(oldest);
    }
    utxoBalanceCache.set(cleanAddr, { result: res, fetchedAt: Date.now() });
    return res;
  };

  const nowNodesKey = getNowNodesApiKey();
  const blockchairKey = getBlockchairApiKey();
  const blockcypherToken = getBlockcypherToken();
  let anyProviderSucceeded = false;

  // 1. Primary Authenticated: NOWNodes Blockbook API (FIXED hostname: ltcbook.nownodes.io)
  if (nowNodesKey) {
    try {
      const utxoRes = await fetch(`https://ltcbook.nownodes.io/api/v2/utxo/${cleanAddr}`, {
        method: "GET",
        headers: { ...DEFAULT_HEADERS, "api-key": nowNodesKey },
        signal: AbortSignal.timeout(5500),
      });
      if (utxoRes.ok) {
        const rawUtxos = await utxoRes.json();
        if (Array.isArray(rawUtxos)) {
          anyProviderSucceeded = true;
          let confSum = 0n;
          let unconfSum = 0n;
          const utxos: LtcUtxo[] = [];
          const confirmedUtxos: LtcUtxo[] = [];
          for (const u of rawUtxos) {
            const val = BigInt(u.value || "0");
            const confs = Number(u.confirmations ?? 0);
            const isConfirmed = Number.isFinite(confs) && confs >= 1;
            const item: LtcUtxo = {
              txid: u.txid,
              vout: Number(u.vout),
              value: val,
              confirmed: isConfirmed,
              confirmations: Number.isFinite(confs) && confs >= 0 ? confs : 0,
            };
            utxos.push(item);
            if (isConfirmed) {
              confSum += val;
              confirmedUtxos.push(item);
            } else {
              unconfSum += val;
            }
          }
          return storeAndReturn({
            balanceSatoshis: confSum + unconfSum,
            confirmedBalanceSatoshis: confSum,
            unconfirmedBalanceSatoshis: unconfSum,
            utxos,
            confirmedUtxos,
          });
        }
      }
    } catch (e) {
      console.warn("[LTC] NOWNodes Blockbook UTXO query warning, falling back:", e);
    }
  }

  // 2. Public Trezor Blockbook cluster (ltc1.trezor.io & ltc2.trezor.io — free, datacenter-friendly)
  for (const bb of PUBLIC_TREZOR_BLOCKBOOKS) {
    if (isProviderCooledDown(bb.key)) continue;
    try {
      const utxoRes = await fetch(`${bb.baseUrl}/utxo/${cleanAddr}`, {
        method: "GET",
        headers: DEFAULT_HEADERS,
        signal: AbortSignal.timeout(5000),
      });
      if (utxoRes.status === 429 || utxoRes.status === 403) {
        markProviderRateLimited(bb.key, 60_000);
      } else if (utxoRes.ok) {
        const rawUtxos = await utxoRes.json();
        if (Array.isArray(rawUtxos)) {
          anyProviderSucceeded = true;
          let confSum = 0n;
          let unconfSum = 0n;
          const utxos: LtcUtxo[] = [];
          const confirmedUtxos: LtcUtxo[] = [];
          for (const u of rawUtxos) {
            const val = BigInt(u.value || "0");
            const confs = Number(u.confirmations ?? (Number(u.height) > 0 ? 1 : 0));
            const isConfirmed = Number.isFinite(confs) && confs >= 1;
            const item: LtcUtxo = {
              txid: u.txid,
              vout: Number(u.vout),
              value: val,
              confirmed: isConfirmed,
              confirmations: Number.isFinite(confs) && confs >= 0 ? confs : 0,
            };
            utxos.push(item);
            if (isConfirmed) {
              confSum += val;
              confirmedUtxos.push(item);
            } else {
              unconfSum += val;
            }
          }
          return storeAndReturn({
            balanceSatoshis: confSum + unconfSum,
            confirmedBalanceSatoshis: confSum,
            unconfirmedBalanceSatoshis: unconfSum,
            utxos,
            confirmedUtxos,
          });
        }
      }
    } catch (e) {
      console.warn(`[LTC] ${bb.key} Blockbook UTXO query warning, falling back:`, e);
    }
  }

  // 3. Fallback: LitecoinSpace / Custom Esplora (lazy tipHeight only when confirmed UTXOs exist)
  if (!isProviderCooledDown("esplora")) {
    try {
      const utxoRes = await fetch(`${getEsploraBaseUrl()}/address/${cleanAddr}/utxo`, {
        method: "GET",
        headers: DEFAULT_HEADERS,
        signal: AbortSignal.timeout(5000),
      });
      if (utxoRes.status === 429 || utxoRes.status === 403) {
        markProviderRateLimited("esplora", 45_000);
      } else if (utxoRes.ok) {
        anyProviderSucceeded = true;
        const rawUtxos = await utxoRes.json();
        const hasConfirmed =
          Array.isArray(rawUtxos) && rawUtxos.some((u: any) => Boolean(u?.status?.confirmed));
        const tipHeight = hasConfirmed ? await getLtcTipHeight() : null;
        let total = 0n;
        let confirmedTotal = 0n;
        let unconfirmedTotal = 0n;
        const utxos: LtcUtxo[] = [];
        const confirmedUtxos: LtcUtxo[] = [];
        if (Array.isArray(rawUtxos)) {
          for (const u of rawUtxos) {
            const val = BigInt(u.value || 0);
            const isConfirmed = Boolean(u?.status?.confirmed);
            const blockHeight = Number(u?.status?.block_height || 0);
            const confs = isConfirmed
              ? tipHeight && blockHeight > 0 && tipHeight >= blockHeight
                ? tipHeight - blockHeight + 1
                : 1
              : 0;
            total += val;
            const item: LtcUtxo = {
              txid: u.txid,
              vout: Number(u.vout),
              value: val,
              confirmed: isConfirmed,
              confirmations: confs,
            };
            utxos.push(item);
            if (isConfirmed) {
              confirmedTotal += val;
              confirmedUtxos.push(item);
            } else {
              unconfirmedTotal += val;
            }
          }
        }
        return storeAndReturn({
          balanceSatoshis: total,
          confirmedBalanceSatoshis: confirmedTotal,
          unconfirmedBalanceSatoshis: unconfirmedTotal,
          utxos,
          confirmedUtxos,
        });
      }
    } catch (e) {
      console.warn("[LTC] Esplora query warning, falling back:", e);
    }
  }

  // 4. Fallback: Blockchair Address Dashboard (cooled down 10m on 429/402/403/430 cloud IP limits)
  if (!isProviderCooledDown("blockchair")) {
    try {
      const keyParam = blockchairKey
        ? `?limit=0,100&key=${encodeURIComponent(blockchairKey)}`
        : "?limit=0,100";
      const bcRes = await fetch(
        `https://api.blockchair.com/litecoin/dashboards/address/${cleanAddr}${keyParam}`,
        { headers: DEFAULT_HEADERS, signal: AbortSignal.timeout(5500) }
      );
      if (bcRes.status === 429 || bcRes.status === 402 || bcRes.status === 403 || bcRes.status === 430) {
        markProviderRateLimited("blockchair", 600_000);
      } else if (bcRes.ok) {
        const payload = await bcRes.json();
        const entry = payload?.data?.[cleanAddr] || payload?.data?.[Object.keys(payload?.data || {})[0]];
        if (entry && Array.isArray(entry.utxo)) {
          anyProviderSucceeded = true;
          const bestBlock = Number(payload?.context?.state || 0);
          let confSum = 0n;
          let unconfSum = 0n;
          const utxos: LtcUtxo[] = [];
          const confirmedUtxos: LtcUtxo[] = [];
          for (const u of entry.utxo) {
            const val = BigInt(u.value || 0);
            const blockId = Number(u.block_id ?? -1);
            const isConfirmed = blockId > 0;
            const confs =
              isConfirmed && bestBlock >= blockId ? bestBlock - blockId + 1 : isConfirmed ? 1 : 0;
            const item: LtcUtxo = {
              txid: String(u.transaction_hash),
              vout: Number(u.index),
              value: val,
              confirmed: isConfirmed,
              confirmations: confs,
            };
            utxos.push(item);
            if (isConfirmed) {
              confSum += val;
              confirmedUtxos.push(item);
            } else {
              unconfSum += val;
            }
          }
          return storeAndReturn({
            balanceSatoshis: confSum + unconfSum,
            confirmedBalanceSatoshis: confSum,
            unconfirmedBalanceSatoshis: unconfSum,
            utxos,
            confirmedUtxos,
          });
        }
      }
    } catch (e) {
      console.warn("[LTC] Blockchair query warning, falling back:", e);
    }
  }

  // 4. Fallback: BlockCypher API
  if (!isProviderCooledDown("blockcypher")) {
    try {
      const tok = blockcypherToken ? `&token=${encodeURIComponent(blockcypherToken)}` : "";
      const bcRes = await fetch(
        `https://api.blockcypher.com/v1/ltc/main/addrs/${cleanAddr}?unspentOnly=true${tok}`,
        {
          method: "GET",
          headers: DEFAULT_HEADERS,
          signal: AbortSignal.timeout(5000),
        }
      );
      if (bcRes.status === 429) {
        markProviderRateLimited("blockcypher", 60_000);
      } else if (bcRes.ok) {
        anyProviderSucceeded = true;
        const data = await bcRes.json();
        const confirmedRefs = Array.isArray(data.txrefs) ? data.txrefs : [];
        const unconfirmedRefs = Array.isArray(data.unconfirmed_txrefs) ? data.unconfirmed_txrefs : [];
        let confSum = 0n;
        let unconfSum = 0n;
        const utxos: LtcUtxo[] = [];
        const confirmedUtxos: LtcUtxo[] = [];
        for (const u of confirmedRefs) {
          const val = BigInt(u.value || 0);
          const confs = Number(u.confirmations ?? 0);
          const isConfirmed = Number.isFinite(confs) && confs >= 1;
          const item: LtcUtxo = {
            txid: u.tx_hash,
            vout: Number(u.tx_output_n),
            value: val,
            confirmed: isConfirmed,
            confirmations: Number.isFinite(confs) && confs >= 0 ? confs : 0,
          };
          utxos.push(item);
          if (isConfirmed) {
            confSum += val;
            confirmedUtxos.push(item);
          } else {
            unconfSum += val;
          }
        }
        for (const u of unconfirmedRefs) {
          const val = BigInt(u.value || 0);
          const item: LtcUtxo = {
            txid: u.tx_hash,
            vout: Number(u.tx_output_n),
            value: val,
            confirmed: false,
            confirmations: 0,
          };
          utxos.push(item);
          unconfSum += val;
        }
        return storeAndReturn({
          balanceSatoshis: confSum + unconfSum,
          confirmedBalanceSatoshis: confSum,
          unconfirmedBalanceSatoshis: unconfSum,
          utxos,
          confirmedUtxos,
        });
      }
    } catch (e) {
      console.warn("[LTC] BlockCypher query warning:", e);
    }
  }

  if (!anyProviderSucceeded) {
    throw new Error(`All LTC indexers rate-limited or unavailable while querying ${cleanAddr}.`);
  }

  return storeAndReturn({
    balanceSatoshis: 0n,
    confirmedBalanceSatoshis: 0n,
    unconfirmedBalanceSatoshis: 0n,
    utxos: [],
    confirmedUtxos: [],
  });
}

/**
 * Broadcasts a raw signed LTC transaction hex across 6 independent endpoints:
 * 1. NOWNodes Core JSON-RPC (ltc.nownodes.io sendrawtransaction)
 * 2. NOWNodes Blockbook (ltcbook.nownodes.io/api/v2/sendtx/)
 * 3. Tatum v3 (/v3/litecoin/broadcast)
 * 4. Blockchair (/litecoin/push/transaction)
 * 5. LitecoinSpace / Custom Esplora (/tx)
 * 6. BlockCypher (/txs/push)
 */
export async function broadcastLtcTransaction(rawTxHex: string): Promise<string> {
  const nowNodesKey = getNowNodesApiKey();
  const tatumKey = getTatumApiKey();
  const blockchairKey = getBlockchairApiKey();
  const blockcypherToken = getBlockcypherToken();

  // 1. NOWNodes Raw Litecoin Core JSON-RPC + Blockbook sendtx
  if (nowNodesKey) {
    try {
      const rpcRes = await fetch("https://ltc.nownodes.io", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "api-key": nowNodesKey,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "zkpay-sendtx",
          method: "sendrawtransaction",
          params: [rawTxHex],
        }),
        signal: AbortSignal.timeout(6500),
      });
      if (rpcRes.ok) {
        const rpcData = await rpcRes.json();
        if (typeof rpcData?.result === "string" && /^[0-9a-fA-F]{64}$/.test(rpcData.result.trim())) {
          return rpcData.result.trim();
        }
      }
    } catch (e) {
      console.warn("[LTC] NOWNodes Core RPC broadcast warning, trying Blockbook:", e);
    }

    try {
      const bbRes = await fetch("https://ltcbook.nownodes.io/api/v2/sendtx/", {
        method: "POST",
        headers: { "Content-Type": "text/plain", "api-key": nowNodesKey },
        body: rawTxHex,
        signal: AbortSignal.timeout(6500),
      });
      if (bbRes.ok) {
        const data = await bbRes.json();
        if (data?.result && /^[0-9a-fA-F]{64}$/.test(String(data.result).trim())) {
          return String(data.result).trim();
        }
      }
    } catch (e) {
      console.warn("[LTC] NOWNodes Blockbook broadcast warning, falling back:", e);
    }
  }

  // 1c. Alchemy Litecoin JSON-RPC (sendrawtransaction)
  const alchemyTxid = await callAlchemyLtcRpc<string>("sendrawtransaction", [rawTxHex], 6500);
  if (typeof alchemyTxid === "string" && /^[0-9a-fA-F]{64}$/.test(alchemyTxid.trim())) {
    return alchemyTxid.trim();
  }

  // 2. Public Trezor Blockbook cluster broadcast (ltc1.trezor.io & ltc2.trezor.io)
  for (const bb of PUBLIC_TREZOR_BLOCKBOOKS) {
    if (isProviderCooledDown(bb.key)) continue;
    try {
      const bbRes = await fetch(`${bb.baseUrl}/sendtx/`, {
        method: "POST",
        headers: { "Content-Type": "text/plain", "User-Agent": DEFAULT_HEADERS["User-Agent"] },
        body: rawTxHex,
        signal: AbortSignal.timeout(6500),
      });
      if (bbRes.status === 429 || bbRes.status === 403) {
        markProviderRateLimited(bb.key, 60_000);
        continue;
      }
      if (bbRes.ok) {
        const data = await bbRes.json();
        if (data?.result && /^[0-9a-fA-F]{64}$/.test(String(data.result).trim())) {
          return String(data.result).trim();
        }
      }
    } catch (e) {
      console.warn(`[LTC] ${bb.key} Blockbook broadcast warning, falling back:`, e);
    }
  }

  // 3. Tatum v3 (if TATUM_API_KEY configured)
  if (tatumKey && !isProviderCooledDown("tatum")) {
    try {
      const res = await fetch("https://api.tatum.io/v3/litecoin/broadcast", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-api-key": tatumKey },
        body: JSON.stringify({ txData: rawTxHex }),
        signal: AbortSignal.timeout(6500),
      });
      if (res.status === 429) markProviderRateLimited("tatum", 30_000);
      if (res.ok) {
        const d = await res.json();
        if (d?.txId && /^[0-9a-fA-F]{64}$/.test(String(d.txId).trim())) {
          return String(d.txId).trim();
        }
      }
    } catch (e) {
      console.warn("[LTC] Tatum broadcast warning, falling back:", e);
    }
  }

  // 3. Blockchair push/transaction
  if (!isProviderCooledDown("blockchair")) {
    try {
      const keyParam = blockchairKey ? `?key=${encodeURIComponent(blockchairKey)}` : "";
      const res = await fetch(`https://api.blockchair.com/litecoin/push/transaction${keyParam}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...DEFAULT_HEADERS },
        body: JSON.stringify({ data: rawTxHex }),
        signal: AbortSignal.timeout(6500),
      });
      if (res.status === 429 || res.status === 402) markProviderRateLimited("blockchair", 60_000);
      if (res.ok) {
        const d = await res.json();
        const hash = d?.data?.transaction_hash;
        if (typeof hash === "string" && /^[0-9a-fA-F]{64}$/.test(hash.trim())) {
          return hash.trim();
        }
      }
    } catch (e) {
      console.warn("[LTC] Blockchair broadcast warning, falling back:", e);
    }
  }

  // 4. LitecoinSpace / Custom Esplora /api/tx
  if (!isProviderCooledDown("esplora")) {
    try {
      const res = await fetch(`${getEsploraBaseUrl()}/tx`, {
        method: "POST",
        headers: { "Content-Type": "text/plain", "User-Agent": DEFAULT_HEADERS["User-Agent"] },
        body: rawTxHex,
        signal: AbortSignal.timeout(6500),
      });
      if (res.status === 429) markProviderRateLimited("esplora", 45_000);
      if (res.ok) {
        const txid = (await res.text()).trim();
        if (/^[0-9a-fA-F]{64}$/.test(txid)) {
          return txid;
        }
      }
    } catch (e) {
      console.warn("[LTC] Esplora broadcast warning, falling back:", e);
    }
  }

  // 5. BlockCypher
  if (!isProviderCooledDown("blockcypher")) {
    try {
      const tok = blockcypherToken ? `?token=${encodeURIComponent(blockcypherToken)}` : "";
      const res = await fetch(`https://api.blockcypher.com/v1/ltc/main/txs/push${tok}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...DEFAULT_HEADERS },
        body: JSON.stringify({ tx: rawTxHex }),
        signal: AbortSignal.timeout(6500),
      });
      if (res.status === 429) markProviderRateLimited("blockcypher", 60_000);
      if (res.ok) {
        const data = await res.json();
        if (data?.tx?.hash) return String(data.tx.hash).trim();
      }
    } catch (e) {
      console.warn("[LTC] BlockCypher broadcast warning:", e);
    }
  }

  throw new Error(
    "Failed to broadcast LTC transaction across all providers (NOWNodes, Tatum, Blockchair, Esplora, BlockCypher) due to rate-limit or network unavailability."
  );
}

/**
 * Constructs, signs, and broadcasts an LTC proxy sweep transaction.
 * Sends fee(s) to Treasury (and Partner if present), net to Solver, minus miner fee.
 */
export async function sweepLtcDeposit(params: {
  proxyAddress: string;
  privKeyHex: string;
  solverAddress: string;
  treasuryAddress: string;
  partnerAddress?: string | null;
  zkpayFeeSatoshis: bigint;
  partnerFeeSatoshis?: bigint;
  confirmedOnly?: boolean;
}): Promise<string> {
  const {
    proxyAddress,
    privKeyHex,
    solverAddress,
    treasuryAddress,
    partnerAddress,
    zkpayFeeSatoshis,
    partnerFeeSatoshis = 0n,
    confirmedOnly = false,
  } = params;

  const balInfo = await getLtcBalanceAndUtxos(proxyAddress);
  const utxos = confirmedOnly ? balInfo.confirmedUtxos : balInfo.utxos;
  const balanceSatoshis = confirmedOnly ? balInfo.confirmedBalanceSatoshis : balInfo.balanceSatoshis;
  if (utxos.length === 0 || balanceSatoshis <= 0n) {
    throw new Error(`No ${confirmedOnly ? "confirmed " : ""}UTXOs found on LTC proxy address ${proxyAddress}.`);
  }

  const MINER_FEE_SATOSHIS = BigInt(utxos.length) * 350n + 2650n;

  let effectiveZkpayFee = zkpayFeeSatoshis;
  let effectivePartnerFee = partnerFeeSatoshis;

  if (treasuryAddress.toLowerCase() === proxyAddress.toLowerCase()) {
    effectiveZkpayFee = 0n;
  }

  if (effectiveZkpayFee < LTC_DUST_THRESHOLD_SATOSHIS) {
    if (effectiveZkpayFee > 0n) {
      console.log(
        `[LTC] ZkPay fee (${effectiveZkpayFee} sats) below dust limit (${LTC_DUST_THRESHOLD_SATOSHIS} sats); rolling into solver amount.`
      );
    }
    effectiveZkpayFee = 0n;
  }

  if (
    !partnerAddress ||
    partnerAddress.toLowerCase() === proxyAddress.toLowerCase() ||
    effectivePartnerFee < LTC_DUST_THRESHOLD_SATOSHIS
  ) {
    if (effectivePartnerFee > 0n) {
      console.log(
        `[LTC] Partner fee (${effectivePartnerFee} sats) below dust limit (${LTC_DUST_THRESHOLD_SATOSHIS} sats); rolling into solver amount.`
      );
    }
    effectivePartnerFee = 0n;
  }

  const totalFeeSatoshis = effectiveZkpayFee + effectivePartnerFee;
  const netSolverSatoshis = balanceSatoshis - totalFeeSatoshis - MINER_FEE_SATOSHIS;

  if (netSolverSatoshis < LTC_DUST_THRESHOLD_SATOSHIS) {
    throw new Error(
      `LTC solver output (${netSolverSatoshis} sats) is below the dust threshold (${LTC_DUST_THRESHOLD_SATOSHIS} sats). Deposit balance: ${balanceSatoshis} sats.`
    );
  }

  const bitcoin = await import("bitcoinjs-lib");
  const { ECPairFactory } = await import("ecpair");
  const { pureSecp256k1 } = await import("./pureSecp256k1");

  try {
    if (typeof (bitcoin as any).initEccLib === "function") {
      (bitcoin as any).initEccLib(pureSecp256k1);
    }
  } catch {}

  const ECPair = ECPairFactory(pureSecp256k1 as any);
  const cleanHex = privKeyHex.replace(/^0x/, "");
  const keyPair = ECPair.fromPrivateKey(Buffer.from(cleanHex, "hex"), { network: LITECOIN_NETWORK });
  const psbt = new bitcoin.Psbt({ network: LITECOIN_NETWORK });

  for (const utxo of utxos) {
    const nonWitnessUtxo = await fetchLtcRawTxBuffer(utxo.txid);
    psbt.addInput({
      hash: utxo.txid,
      index: utxo.vout,
      nonWitnessUtxo,
    });
  }

  const normalizeLtcOutAddr = (a: string) => {
    const t = a.trim();
    return t.toLowerCase().startsWith("ltc1") ? t.toLowerCase() : t;
  };

  psbt.addOutput({
    address: normalizeLtcOutAddr(solverAddress),
    value: Number(netSolverSatoshis),
  });

  if (
    effectiveZkpayFee >= LTC_DUST_THRESHOLD_SATOSHIS &&
    treasuryAddress.toLowerCase() !== solverAddress.toLowerCase()
  ) {
    psbt.addOutput({
      address: normalizeLtcOutAddr(treasuryAddress),
      value: Number(effectiveZkpayFee),
    });
  }

  if (partnerAddress && effectivePartnerFee >= LTC_DUST_THRESHOLD_SATOSHIS) {
    psbt.addOutput({
      address: normalizeLtcOutAddr(partnerAddress),
      value: Number(effectivePartnerFee),
    });
  }

  for (let i = 0; i < utxos.length; i++) {
    psbt.signInput(i, keyPair);
    psbt.validateSignaturesOfInput(i, (pubkey, msghash, signature) =>
      pureSecp256k1.verify(msghash, pubkey, signature)
    );
  }

  psbt.finalizeAllInputs();
  const rawTxHex = psbt.extractTransaction().toHex();

  console.log(`[LTC] Broadcasting raw transaction: ${rawTxHex.slice(0, 100)}...`);
  const txid = await broadcastLtcTransaction(rawTxHex);
  invalidateLtcAddressCache(proxyAddress);
  invalidateLtcAddressCache(solverAddress);
  if (treasuryAddress && treasuryAddress !== solverAddress) {
    invalidateLtcAddressCache(treasuryAddress);
  }
  if (partnerAddress) {
    invalidateLtcAddressCache(partnerAddress);
  }
  cacheRawTxBuffer(txid, Buffer.from(rawTxHex, "hex"));
  console.log(`[LTC] ✓ Broadcast success, txid: ${txid}`);
  return txid;
}

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function encodeBase58Ltc(source: Uint8Array | Buffer): string {
  if (source.length === 0) return "";
  let x = 0n;
  for (let i = 0; i < source.length; i++) {
    x = (x << 8n) | BigInt(source[i]);
  }
  let str = "";
  while (x > 0n) {
    const mod = Number(x % 58n);
    x = x / 58n;
    str = BASE58_ALPHABET[mod] + str;
  }
  for (let i = 0; i < source.length && source[i] === 0; i++) {
    str = "1" + str;
  }
  return str;
}

function decodeBase58Ltc(str: string): Buffer {
  if (str.length === 0) return Buffer.alloc(0);
  let x = 0n;
  for (let i = 0; i < str.length; i++) {
    const val = BASE58_ALPHABET.indexOf(str[i]);
    if (val === -1) throw new Error(`Invalid Base58 character: ${str[i]}`);
    x = x * 58n + BigInt(val);
  }
  const bytes: number[] = [];
  while (x > 0n) {
    bytes.push(Number(x & 0xffn));
    x >>= 8n;
  }
  bytes.reverse();
  let leadingZeros = 0;
  for (let i = 0; i < str.length && str[i] === "1"; i++) leadingZeros++;
  const result = Buffer.alloc(leadingZeros + bytes.length);
  for (let i = 0; i < bytes.length; i++) result[leadingZeros + i] = bytes[i];
  return result;
}

/**
 * Parses a Litecoin private key from either 32-byte hex (with/without 0x) or Base58Check WIF.
 */
export function parseLtcPrivateKeyHex(privKeyInput: string): string {
  let clean = (privKeyInput || "").trim();
  if (
    (clean.startsWith('"') && clean.endsWith('"')) ||
    (clean.startsWith("'") && clean.endsWith("'"))
  ) {
    clean = clean.slice(1, -1).trim();
  }
  const noPrefix = clean.replace(/^0x/i, "");
  if (/^[0-9a-fA-F]{64}$/.test(noPrefix)) {
    return noPrefix.toLowerCase();
  }

  const decoded = decodeBase58Ltc(clean);
  if (decoded.length !== 37 && decoded.length !== 38) {
    throw new Error("Invalid Litecoin private key format (expected 64-char hex or WIF).");
  }
  const payload = decoded.subarray(0, decoded.length - 4);
  const checksum = decoded.subarray(decoded.length - 4);
  const h1 = crypto.createHash("sha256").update(payload).digest();
  const h2 = crypto.createHash("sha256").update(h1).digest();
  if (!h2.subarray(0, 4).equals(checksum)) {
    throw new Error("Invalid Litecoin WIF checksum.");
  }
  return payload.subarray(1, 33).toString("hex");
}

/**
 * Derives the Litecoin mainnet P2PKH ('L...') address from a 32-byte hex or WIF private key.
 */
export function deriveLtcAddressFromPrivKey(privKeyInput: string): string {
  const hex = parseLtcPrivateKeyHex(privKeyInput);
  const privBuf = Buffer.from(hex, "hex");
  const ecdh = crypto.createECDH("secp256k1");
  ecdh.setPrivateKey(privBuf);
  const compressedPub = Buffer.from(ecdh.getPublicKey(null, "compressed"));
  const sha = crypto.createHash("sha256").update(compressedPub).digest();
  const ripemd = crypto.createHash("ripemd160").update(sha).digest();
  const payload = Buffer.concat([Buffer.from([0x30]), ripemd]);
  const check1 = crypto.createHash("sha256").update(payload).digest();
  const check2 = crypto.createHash("sha256").update(check1).digest();
  return encodeBase58Ltc(Buffer.concat([payload, check2.subarray(0, 4)]));
}

/**
 * Sends a specific amount of LTC from the Liquidity Hot Wallet to `toAddress`,
 * returning remaining change back to `fromAddress`.
 */
export async function sendLtcFromLiquidityWallet(params: {
  fromAddress: string;
  privKeyInput: string;
  toAddress: string;
  amountSatoshis: bigint;
}): Promise<string> {
  const { fromAddress, privKeyInput, toAddress, amountSatoshis } = params;
  if (amountSatoshis < LTC_DUST_THRESHOLD_SATOSHIS) {
    throw new Error(
      `LTC payout amount (${amountSatoshis} sats) is below dust limit (${LTC_DUST_THRESHOLD_SATOSHIS} sats).`
    );
  }

  const privKeyHex = parseLtcPrivateKeyHex(privKeyInput);
  const { balanceSatoshis, utxos, confirmedUtxos } = await getLtcBalanceAndUtxos(fromAddress);

  // Exclude recently spent UTXOs that indexers may not have evicted yet
  const spentSet = new Set<string>();
  const db = await getMongoDb();
  if (db) {
    const activeSpent = await db
      .collection("liquidity_spent_utxos")
      .find({ expiresAt: { $gt: new Date() } })
      .toArray()
      .catch(() => []);
    for (const s of activeSpent) {
      if (s?.outpoint) spentSet.add(String(s.outpoint));
    }
  }

  const unspentUtxos = utxos.filter((u) => !spentSet.has(`${u.txid}:${u.vout}`));
  const unspentConfirmed = confirmedUtxos.filter((u) => !spentSet.has(`${u.txid}:${u.vout}`));

  if (unspentUtxos.length === 0 || balanceSatoshis < amountSatoshis) {
    throw new Error(
      `Insufficient LTC balance in liquidity wallet (${balanceSatoshis} sats < ${amountSatoshis} sats).`
    );
  }

  const orderedPool = [
    ...unspentConfirmed.slice().sort((a, b) => (b.value > a.value ? 1 : -1)),
    ...unspentUtxos.filter((u) => !u.confirmed).sort((a, b) => (b.value > a.value ? 1 : -1)),
  ];

  const selected: LtcUtxo[] = [];
  let selectedSum = 0n;
  let minerFee = 3000n;

  for (const u of orderedPool) {
    selected.push(u);
    selectedSum += u.value;
    minerFee = BigInt(selected.length) * 350n + 2650n;
    if (selectedSum >= amountSatoshis + minerFee) {
      break;
    }
  }

  if (selectedSum < amountSatoshis + minerFee) {
    throw new Error(
      `Insufficient spendable LTC after miner fee (${selectedSum} sats < ${amountSatoshis + minerFee} sats).`
    );
  }

  const changeSatoshis = selectedSum - amountSatoshis - minerFee;

  const bitcoin = await import("bitcoinjs-lib");
  const { ECPairFactory } = await import("ecpair");
  const { pureSecp256k1 } = await import("./pureSecp256k1");

  try {
    if (typeof (bitcoin as any).initEccLib === "function") {
      (bitcoin as any).initEccLib(pureSecp256k1);
    }
  } catch {}

  const ECPair = ECPairFactory(pureSecp256k1 as any);
  const keyPair = ECPair.fromPrivateKey(Buffer.from(privKeyHex, "hex"), {
    network: LITECOIN_NETWORK,
  });
  const psbt = new bitcoin.Psbt({ network: LITECOIN_NETWORK });

  for (const utxo of selected) {
    const nonWitnessUtxo = await fetchLtcRawTxBuffer(utxo.txid);
    psbt.addInput({
      hash: utxo.txid,
      index: utxo.vout,
      nonWitnessUtxo,
    });
  }

  const normalizeLtcOutAddr = (a: string) => {
    const t = a.trim();
    return t.toLowerCase().startsWith("ltc1") ? t.toLowerCase() : t;
  };

  psbt.addOutput({
    address: normalizeLtcOutAddr(toAddress),
    value: Number(amountSatoshis),
  });

  if (changeSatoshis >= LTC_DUST_THRESHOLD_SATOSHIS) {
    psbt.addOutput({
      address: normalizeLtcOutAddr(fromAddress),
      value: Number(changeSatoshis),
    });
  }

  for (let i = 0; i < selected.length; i++) {
    psbt.signInput(i, keyPair);
    psbt.validateSignaturesOfInput(i, (pubkey, msghash, signature) =>
      pureSecp256k1.verify(msghash, pubkey, signature)
    );
  }

  psbt.finalizeAllInputs();
  const rawTxHex = psbt.extractTransaction().toHex();
  const txid = await broadcastLtcTransaction(rawTxHex);
  invalidateLtcAddressCache(fromAddress);
  cacheRawTxBuffer(txid, Buffer.from(rawTxHex, "hex"));

  if (db) {
    const expiresAt = new Date(Date.now() + 10 * 60_000);
    await Promise.all(
      selected.map((u) =>
        db
          .collection("liquidity_spent_utxos")
          .updateOne(
            { outpoint: `${u.txid}:${u.vout}` },
            { $set: { outpoint: `${u.txid}:${u.vout}`, txid, expiresAt } },
            { upsert: true }
          )
          .catch(() => {})
      )
    );
  }
  console.log(
    `[LTC Liquidity] ✓ Sent ${amountSatoshis} sats to ${toAddress} (change: ${changeSatoshis} sats), txid: ${txid}`
  );
  return txid;
}
