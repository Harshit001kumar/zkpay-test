const USDC = process.env.NEXT_PUBLIC_USDC_ADDRESS || "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const TREASURY = process.env.NEXT_PUBLIC_TREASURY_ADDRESS || "0xb856b24fb054135deba5e0309edd31ed6a8afbe2";

export const CONTRACTS = {
  // Native USDC on Base Mainnet
  USDC: USDC as `0x${string}`,

  // ZkPay Treasury (receives platform swap fees)
  TREASURY: TREASURY as `0x${string}`,

  // ZkPay Refund Wallet (holds unclaimed user refunds)
  REFUND_WALLET: (process.env.NEXT_PUBLIC_REFUND_WALLET_ADDRESS ||
    process.env.ZKPAY_REFUND_WALLET ||
    TREASURY) as `0x${string}`,
} as const;

// Server-only paid RPC keys: never read NEXT_PUBLIC_* here because constants.ts is bundled for clients.
const INFURA_KEY =
  process.env.INFURA_API_KEY ||
  process.env.INFURA_PROJECT_ID ||
  process.env.INFURA_KEY;
const INFURA_RPC = INFURA_KEY ? `https://base-mainnet.infura.io/v3/${INFURA_KEY.trim().replace(/^["']|["']$/g, "")}` : null;

const NOWNODES_KEY =
  process.env.NOWNODES_API_KEY ||
  process.env.NOWNODES_KEY;
const NOWNODES_BASE_RPC = NOWNODES_KEY ? `https://base.nownodes.io` : null;

export const BASE_RPC_URLS = [
  process.env.NEXT_PUBLIC_RPC_URL,
  process.env.BASE_RPC_URL,
  INFURA_RPC,
  NOWNODES_BASE_RPC,
  "https://mainnet.base.org",
  "https://base-rpc.publicnode.com",
  "https://base.llamarpc.com",
  "https://1rpc.io/base",
  "https://base.drpc.org",
].filter(Boolean) as string[];

export const CHAIN = {
  id: Number(process.env.NEXT_PUBLIC_CHAIN_ID) || 8453, // Base Mainnet
  name: "Base",
  rpcUrl: INFURA_RPC || process.env.NEXT_PUBLIC_RPC_URL || "https://base.llamarpc.com",
  rpcUrls: BASE_RPC_URLS,
  blockExplorer: "https://basescan.org",
} as const;

// Platform fee (2% default take rate on swaps, split 50/50 with partners)
export const PLATFORM_FEE_BPS = 200; // 200 basis points = 2%

export const APP_NAME = "ZkPay";
export const APP_DESCRIPTION = "Instant Cross-Chain Swap Engine & Developer API";

// ─── SWAP API: Curated Token Allowlist ───
// Only tokens listed here are exposed by ZkPay's /swap/tokens endpoint and accepted by /swap/quote + /swap/create.
export const SWAP_ALLOWED_TOKENS = [
  // ── BTC ──
  { symbol: "BTC", name: "Bitcoin", assetId: "zkp:btc:BTC", blockchain: "btc", decimals: 8 },
  // ── ETH ──
  { symbol: "ETH", name: "Ethereum", assetId: "zkp:eth:ETH", blockchain: "eth", decimals: 18 },
  { symbol: "ETH", name: "Ethereum (Base)", assetId: "zkp:base:ETH", blockchain: "base", decimals: 18 },
  // ── SOL ──
  { symbol: "SOL", name: "Solana", assetId: "zkp:sol:SOL", blockchain: "sol", decimals: 9 },
  // ── Stablecoins: USDC ──
  { symbol: "USDC", name: "USDC (Base)", assetId: "zkp:base:USDC", blockchain: "base", decimals: 6 },
  { symbol: "USDC", name: "USDC (Ethereum)", assetId: "zkp:eth:USDC", blockchain: "eth", decimals: 6 },
  { symbol: "USDC", name: "USDC (Solana)", assetId: "zkp:sol:USDC", blockchain: "sol", decimals: 6 },
  { symbol: "USDC", name: "USDC (Polygon)", assetId: "zkp:polygon:USDC", blockchain: "polygon", decimals: 6 },
  // ── Stablecoins: USDT ──
  { symbol: "USDT", name: "Tether (Ethereum)", assetId: "zkp:eth:USDT", blockchain: "eth", decimals: 6 },
  { symbol: "USDT", name: "Tether (Solana)", assetId: "zkp:sol:USDT", blockchain: "sol", decimals: 6 },
  { symbol: "USDT", name: "Tether (TRC20)", assetId: "zkp:tron:USDT", blockchain: "tron", decimals: 6 },
  { symbol: "USDT", name: "Tether (Polygon)", assetId: "zkp:polygon:USDT", blockchain: "polygon", decimals: 6 },
  // ── Other majors ──
  { symbol: "POL", name: "Polygon (POL)", assetId: "zkp:polygon:POL", blockchain: "polygon", decimals: 18 },
  { symbol: "BNB", name: "BNB (BSC)", assetId: "zkp:bsc:BNB", blockchain: "bsc", decimals: 18 },
  { symbol: "TRX", name: "Tron", assetId: "zkp:tron:TRX", blockchain: "tron", decimals: 6 },
  { symbol: "LTC", name: "Litecoin", assetId: "zkp:ltc:LTC", blockchain: "ltc", decimals: 8 },
] as const;

export const DEPOSIT_ASSETS = SWAP_ALLOWED_TOKENS;

// Chains ZkPay officially supports for swaps ("arb" temporarily disabled while relayer gas is replenished)
export const SWAP_ALLOWED_CHAINS = new Set(["btc", "eth", "base", "sol", "bsc", "tron", "ltc", "polygon"]);
export const TEMPORARILY_DISABLED_CHAINS = new Set(["arb", "arbitrum"]);

// Base USDC — default destination asset when toAsset is omitted
export const TARGET_ASSET = {
  coin: "USDC",
  network: "base",
  assetId: "zkp:base:USDC",
  decimals: 6,
};

// ─── SWAP FEE RECIPIENT & DESTINATION FALLBACKS ───
export const DESTINATION_FALLBACK_ADDRESSES: Record<string, string> = {
  eth: process.env.TREASURY_ETH || TREASURY,
  base: process.env.TREASURY_BASE || TREASURY,
  arb: process.env.TREASURY_ARB || TREASURY,
  bsc: process.env.TREASURY_BSC || TREASURY,
  polygon: process.env.TREASURY_POLYGON || TREASURY,
  pol: process.env.TREASURY_POLYGON || TREASURY,
  matic: process.env.TREASURY_POLYGON || TREASURY,
  sol: process.env.TREASURY_SOL || "Gpn7iW3zAMt2UXZ6kb3MCEmXrQxkH7VrzR3dDKe58Ldf",
  btc: process.env.TREASURY_BTC || "bc1qg52t5l20hfhmk7nkwe62s4xt3qr2fedwqmu6up",
  tron: process.env.TREASURY_TRON || "TSsMeYZRBVp2oSocHbbZJJPSWLFKaAy28j",
  ltc: process.env.TREASURY_LTC || "LdmUa92dDxtp84nwJQgdjmayJqE1ESKza4",
};

export const TREASURY_ADDRESSES = DESTINATION_FALLBACK_ADDRESSES;

/**
 * Extracts the blockchain identifier from a ZkPay assetId.
 */
export function resolveChainFromAssetId(assetId: string): string | null {
  if (!assetId) return null;
  const match = SWAP_ALLOWED_TOKENS.find((t) => t.assetId.toLowerCase() === assetId.toLowerCase());
  if (match) return match.blockchain;

  const lower = assetId.toLowerCase();
  if (lower.includes(":base")) return "base";
  if (lower.includes(":eth")) return "eth";
  if (lower.includes(":arb")) return "arb";
  if (lower.includes(":sol")) return "sol";
  if (lower.includes(":btc")) return "btc";
  if (lower.includes(":tron")) return "tron";
  if (lower.includes(":ltc")) return "ltc";
  if (lower.includes(":bsc") || lower.includes(":bnb") || lower.includes(":56_") || lower.includes("56_")) return "bsc";
  if (lower.includes(":polygon") || lower.includes(":matic") || lower.includes("137_") || lower.includes(":pol")) return "polygon";
  return null;
}

/**
 * Normalizes user/chain input strings to standard lowercase chain identifiers.
 */
export function normalizeChain(chain?: string | null): string | undefined {
  if (!chain) return undefined;
  const c = chain.trim().toLowerCase();
  if (c === "sol" || c === "solana") return "sol";
  if (c === "eth" || c === "ethereum" || c === "mainnet") return "eth";
  if (c === "base") return "base";
  if (c === "arb" || c === "arbitrum") return "arb";
  if (c === "bsc" || c === "binance" || c === "bnb") return "bsc";
  if (c === "tron" || c === "trx") return "tron";
  if (c === "btc" || c === "bitcoin") return "btc";
  if (c === "polygon" || c === "matic" || c === "pol" || c === "137") return "polygon";
  if (c === "ltc" || c === "litecoin") return "ltc";
  return c;
}

// Chains routed directly with 0% platform fee to protect users from high L1 network gas
export const ZERO_FEE_CHAINS = new Set(["eth", "ethereum", "btc", "bitcoin"]);

export function isZeroFeeChain(chain?: string | null): boolean {
  if (!chain) return false;
  const c = normalizeChain(chain);
  return c ? ZERO_FEE_CHAINS.has(c) : false;
}

export function getFeeRecipientAddress(): string {
  return (
    process.env.NEXT_PUBLIC_DEPOSIT_FEE_RECIPIENT ||
    process.env.NEXT_PUBLIC_TREASURY_ADDRESS ||
    TREASURY
  );
}

export function getTreasuryAddressForChain(chain?: string | null): string {
  if (!chain) return getFeeRecipientAddress();
  const c = normalizeChain(chain);
  if (!c) return getFeeRecipientAddress();
  return DESTINATION_FALLBACK_ADDRESSES[c] || getFeeRecipientAddress();
}

export function getFallbackDestinationAddress(chain?: string | null): string {
  if (!chain) return TREASURY;
  const c = normalizeChain(chain);
  if (!c) return TREASURY;
  return DESTINATION_FALLBACK_ADDRESSES[c] || TREASURY;
}

export const DEPOSIT_FEE_BPS = 175;
export const DEPOSIT_FEE_RECIPIENT = process.env.NEXT_PUBLIC_DEPOSIT_FEE_RECIPIENT || TREASURY;
