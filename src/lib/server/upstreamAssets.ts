/**
 * Server-only bidirectional mapping between ZkPay public asset IDs (zkp:<chain>:<symbol>)
 * and upstream cross-chain settlement asset IDs.
 *
 * Keeps all upstream provider identifiers strictly out of client bundles, public API
 * responses, and developer documentation while maintaining 100% backwards compatibility
 * with existing MongoDB orders and Paylinks.
 */

export const PUBLIC_TO_UPSTREAM_ASSET_ID: Record<string, string> = {
  "zkp:btc:BTC": "nep141:btc.omft.near",
  "zkp:eth:ETH": "nep141:eth.omft.near",
  "zkp:base:ETH": "nep141:base.omft.near",
  "zkp:sol:SOL": "nep141:sol.omft.near",
  "zkp:base:USDC": "nep141:base-0x833589fcd6edb6e08f4c7c32d4f71b54bda02913.omft.near",
  "zkp:eth:USDC": "nep141:eth-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48.omft.near",
  "zkp:sol:USDC": "nep141:sol-5ce3bf3a31af18be40ba30f721101b4341690186.omft.near",
  "zkp:polygon:POL": "nep141:pol.omdep.near",
  "zkp:polygon:USDC": "nep245:v2_1.omni.hot.tg:137_qiStmoQJDQPTebaPjgx5VBxZv6L",
  "zkp:eth:USDT": "nep141:eth-0xdac17f958d2ee523a2206206994597c13d831ec7.omft.near",
  "zkp:sol:USDT": "nep141:sol-c800a4bd850783ccb82c2b2c7e84175443606352.omft.near",
  "zkp:tron:USDT": "nep141:tron-d28a265909efecdcee7c5028585214ea0b96f015.omft.near",
  "zkp:polygon:USDT": "nep245:v2_1.omni.hot.tg:137_3hpYoaLtt8MP1Z2GH1U473DMRKgr",
  "zkp:bsc:BNB": "nep245:v2_1.omni.hot.tg:56_11111111111111111111",
  "zkp:tron:TRX": "nep141:tron.omft.near",
  "zkp:ltc:LTC": "nep141:ltc.omft.near",
};

const LOWER_PUBLIC_TO_CANONICAL = new Map<string, string>();
const LOWER_UPSTREAM_TO_PUBLIC = new Map<string, string>();

for (const [pubId, upId] of Object.entries(PUBLIC_TO_UPSTREAM_ASSET_ID)) {
  LOWER_PUBLIC_TO_CANONICAL.set(pubId.toLowerCase(), pubId);
  LOWER_UPSTREAM_TO_PUBLIC.set(upId.toLowerCase(), pubId);
}

/**
 * Normalizes any public (`zkp:...`) or legacy upstream asset ID into ZkPay's canonical public `zkp:...` ID.
 */
export function toPublicAssetId(assetId?: string | null): string {
  const clean = (assetId || "").trim();
  if (!clean) return "";
  const lower = clean.toLowerCase();
  return LOWER_PUBLIC_TO_CANONICAL.get(lower) || LOWER_UPSTREAM_TO_PUBLIC.get(lower) || clean;
}

/**
 * Resolves a ZkPay public `zkp:...` asset ID into the upstream settlement provider's asset ID.
 */
export function toUpstreamAssetId(assetId?: string | null): string {
  const clean = (assetId || "").trim();
  if (!clean) return "";
  const pub = LOWER_PUBLIC_TO_CANONICAL.get(clean.toLowerCase());
  if (pub) return PUBLIC_TO_UPSTREAM_ASSET_ID[pub];
  return clean;
}
