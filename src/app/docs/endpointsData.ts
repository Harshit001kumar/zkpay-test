export interface EndpointParameter {
  name: string;
  type: string;
  required: boolean;
  location: "query" | "body" | "header";
  description: string;
  example?: string;
}

export interface EndpointResponseField {
  field: string;
  type: string;
  description: string;
}

export interface EndpointCodeExamples {
  curl: string;
  js: string;
  python: string;
  telegram: string;
}

export interface Endpoint {
  method: "GET" | "POST";
  alsoAcceptsMethod?: "POST";
  path: string;
  title: string;
  description: string;
  category: "swap";
  rateLimit?: string;
  parameters: EndpointParameter[];
  body?: Record<string, any>;
  response: Record<string, any>;
  responseFields: EndpointResponseField[];
  errorResponse?: Record<string, any>;
  codeExamples: EndpointCodeExamples;
}

export const SWAP_API_PROMPT = `# ZkPay Swap API — Complete Integration Specification (v1 / USD Partner Ledger)

You are integrating with ZkPay's non-custodial cross-chain Swap API.
Base URL: https://zkpay.top
Machine-readable JSON discovery & schemas: GET https://zkpay.top/api/v1/swap
Plain-text specification: GET https://zkpay.top/api/v1/swap?format=text
Supported Active Chains: btc, eth, base, polygon, sol, bsc, tron, ltc (arb temporarily paused)

## Authentication & 50/50 Partner Fee Share
- Pass \`X-API-Key: zkpay_live_...\` (or \`Authorization: Bearer zkpay_live_...\`) on \`/api/v1/swap/quote\`, \`/api/v1/swap/create\`, and \`/api/v1/swap/status\`.
- Generate keys and withdraw USD earnings ($1.00 minimum in Base USDC, Polygon USDT, SOL, or LTC) at https://zkpay.top/partner.
- Custom partner fee range: \`totalFeeBps\` from \`170\` to \`450\` bps (default \`200\` bps = 2.00%), split 50/50 between Partner and ZkPay on fee-share routes (Base, Polygon, Solana native SOL, Litecoin native LTC, BSC native BNB).
- High-gas / direct routes (Ethereum L1, Bitcoin, Tron, and non-native SPL/ERC-20 tokens on L1) automatically set \`isDirectRoute: true\` with 0% platform fee (\`totalCustomFeeBps: 0\`).

---

## 1. GET /api/v1/swap/tokens
Query optional \`?chain=base|sol|eth|btc|tron|bsc|ltc|polygon\`.
Rate limit: 60 req/min (IP) · 300 req/min (API Key).

### 200 Response Schema
\`\`\`json
{
  "success": true,
  "count": 15,
  "tokens": [
    {
      "assetId": "zkp:sol:SOL",
      "symbol": "SOL",
      "name": "Solana",
      "blockchain": "sol",
      "decimals": 9,
      "priceUsd": 140.25,
      "iconUrl": "https://..."
    },
    {
      "assetId": "zkp:base:USDC",
      "symbol": "USDC",
      "name": "USDC (Base)",
      "blockchain": "base",
      "decimals": 6,
      "contractAddress": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"
    }
  ]
}
\`\`\`

---

## 2. GET (or POST) /api/v1/swap/quote
Dry-run quote preview with exact 50/50 fee split and minimum output guarantee. Accepts query parameters via \`GET\` or a JSON body via \`POST\`.
Rate limit: 30 req/min (IP) · 120 req/min (API Key).

### Request Parameters (Query for GET · JSON Body for POST)
- \`fromAsset\` (or \`originAsset\`) — string, REQUIRED: Source symbol (\`"SOL"\`, \`"USDC"\`, \`"USDT"\`, \`"LTC"\`, \`"ETH"\`, \`"BTC"\`, \`"BNB"\`, \`"TRX"\`) or ZkPay assetId (\`"zkp:sol:SOL"\`).
- \`amount\` — string, REQUIRED: Swap input in **atomic integer units** (e.g. \`"1000000000"\` for 1 SOL, \`"1000000"\` for 1 USDC). Decimal strings are normalized if passed, but integer atomic strings are recommended.
- \`chain\` (or \`originChain\` / \`fromChain\`) — string, optional: Source chain (\`"sol"\`, \`"base"\`, \`"polygon"\`, \`"ltc"\`, \`"bsc"\`, \`"eth"\`, \`"btc"\`, \`"tron"\`). Required to disambiguate multi-chain symbols like \`USDC\`, \`USDT\`, \`ETH\`.
- \`toAsset\` (or \`destinationAsset\`) — string, optional: Destination symbol or \`zkp:*\` assetId. Defaults to \`"zkp:base:USDC"\`.
- \`destinationChain\` (or \`toChain\`) — string, optional: Target chain. Defaults to \`"base"\`.
- \`totalFeeBps\` (or \`feeBps\`) — number, optional: Custom fee in bps, clamped to \`170..450\` (default \`200\`). Requires valid \`X-API-Key\`.
- \`slippageBps\` — number, optional: Slippage tolerance in bps, clamped to \`10..500\` (default \`100\` = 1.00%).
- \`recipient\` (or \`recipientAddress\`) — string, optional: Validated against destination chain when provided.
- \`refundTo\` — string, optional: Validated against origin chain when provided.

### 200 Response Schema
\`\`\`json
{
  "success": true,
  "quote": {
    "quoteId": "q_1765019200000",
    "swapType": "FLEX_INPUT",
    "originAsset": "zkp:sol:SOL",
    "destinationAsset": "zkp:base:USDC",
    "totalAmountIn": "1000000000",
    "netSwapAmount": "980000000",
    "feeAmount": "20000000",
    "amountIn": "980000000",
    "amountInFormatted": "0.98",
    "amountOut": "137200000",
    "amountOutFormatted": "137.2",
    "minAmountOut": "135828000",
    "minAmountOutFormatted": "135.828",
    "executionPlan": {
      "isDirectRoute": false,
      "type": "UPFRONT_FEE_SPLIT",
      "totalAmountIn": "1000000000",
      "netSwapAmount": "980000000",
      "feeAmount": "20000000",
      "feeAsset": "zkp:sol:SOL",
      "treasuryAddress": "Gpn7iW3zAMt2UXZ6kb3MCEmXrQxkH7VrzR3dDKe58Ldf",
      "partnerFeeRecipient": "0x742d35Cc6634C0532925a3b844Bc454e4438f44e",
      "depositAddress": null,
      "transfers": [
        { "purpose": "PLATFORM_FEE", "recipient": "Gpn7iW3zAMt2UXZ6kb3MCEmXrQxkH7VrzR3dDKe58Ldf", "amount": "20000000" },
        { "purpose": "SWAP_DEPOSIT", "recipient": null, "amount": "980000000" }
      ]
    },
    "feeBreakdown": {
      "isDirectRoute": false,
      "networkProtocolFeeBps": 25,
      "totalCustomFeeBps": 200,
      "feeAmount": "20000000",
      "fixedFeeAmount": "0",
      "zkpayFeeAmount": "10000000",
      "partnerFeeAmount": "10000000",
      "split": {
        "zkpayFeeBps": 100,
        "partnerFeeBps": 100,
        "partnerFeeRecipient": "0x742d35Cc6634C0532925a3b844Bc454e4438f44e",
        "treasuryAddress": "Gpn7iW3zAMt2UXZ6kb3MCEmXrQxkH7VrzR3dDKe58Ldf"
      },
      "totalDeductionsBps": 225,
      "feeSettlementNote": "100% of fee is collected on origin chain (sol) to ZkPay Treasury. Partner 50% share is converted to USD at the live CoinGecko rate upon swap settlement and credited to the Partner Portal balance ($1.00 min withdrawal)."
    },
    "slippageBps": 100,
    "timeEstimateSeconds": 30,
    "expiresAt": "2026-12-06T12:30:00.000Z"
  }
}
\`\`\`

### Quote Error Response (400 / 429 / 502 / 503)
\`\`\`json
{
  "success": false,
  "error": "AMOUNT_BELOW_MINIMUM",
  "message": "Amount is below solver bridge threshold. Minimum required is 250000 atomic units.",
  "minAmountRequired": "250000"
}
\`\`\`
Error codes: \`MISSING_REQUIRED_FIELDS\`, \`INVALID_INPUT_TYPE\`, \`UNSUPPORTED_ASSET\`, \`SAME_ASSET_SWAP\`, \`INVALID_AMOUNT\`, \`AMOUNT_BELOW_MINIMUM\`, \`INVALID_RECIPIENT\`, \`INVALID_REFUND_ADDRESS\`, \`NO_SOLVER_LIQUIDITY\`, \`PAIR_UNAVAILABLE\`, \`CHAIN_TEMPORARILY_DISABLED\`, \`SOLVER_NETWORK_BUSY\`.

---

## 3. POST /api/v1/swap/create
Commits a live swap order and returns a single-use \`order.deposit.address\`. Users send 100% of their deposit to \`order.deposit.address\`.
Rate limit: 10 req/min (IP) · 60 req/min (API Key).

### Request Body
\`\`\`json
{
  "fromAsset": "SOL",
  "chain": "sol",
  "toAsset": "USDC",
  "destinationChain": "base",
  "amount": "1000000000",
  "recipient": "0x742d35Cc6634C0532925a3b844Bc454e4438f44e",
  "refundTo": "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU",
  "totalFeeBps": 200,
  "slippageBps": 100
}
\`\`\`

### 200 Response Schema
\`\`\`json
{
  "success": true,
  "order": {
    "swapId": "swp_1765019200000_a1b2c3d4e5f6",
    "swapType": "FLEX_INPUT",
    "status": "PENDING_DEPOSIT",
    "deposit": {
      "address": "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
      "memo": null,
      "amount": "1",
      "swapType": "FLEX_INPUT",
      "deadline": "2026-12-06T12:30:00.000Z"
    },
    "settlement": {
      "recipient": "0x742d35Cc6634C0532925a3b844Bc454e4438f44e",
      "destinationAsset": "zkp:base:USDC",
      "estimatedAmountOut": "137.2",
      "minAmountOut": "135.828",
      "timeEstimateSeconds": 30
    },
    "executionPlan": {
      "isDirectRoute": false,
      "type": "UPFRONT_FEE_SPLIT",
      "totalAmountIn": "1000000000",
      "netSwapAmount": "980000000",
      "feeAmount": "20000000",
      "feeAsset": "zkp:sol:SOL",
      "treasuryAddress": "Gpn7iW3zAMt2UXZ6kb3MCEmXrQxkH7VrzR3dDKe58Ldf",
      "partnerFeeRecipient": "0x742d35Cc6634C0532925a3b844Bc454e4438f44e",
      "depositAddress": "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
      "transfers": [
        { "purpose": "PLATFORM_FEE", "recipient": "Gpn7iW3zAMt2UXZ6kb3MCEmXrQxkH7VrzR3dDKe58Ldf", "amount": "20000000" },
        { "purpose": "SWAP_DEPOSIT", "recipient": "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", "amount": "980000000" }
      ]
    },
    "feeSplit": {
      "isDirectRoute": false,
      "totalCustomFeeBps": 200,
      "feeAmount": "20000000",
      "fixedFeeAmount": "0",
      "zkpayFeeAmount": "10000000",
      "partnerFeeAmount": "10000000",
      "zkpayFeeBps": 100,
      "partnerFeeBps": 100,
      "partnerFeeRecipient": "0x742d35Cc6634C0532925a3b844Bc454e4438f44e",
      "networkProtocolFeeBps": 25,
      "totalDeductionsBps": 225,
      "treasuryAddress": "Gpn7iW3zAMt2UXZ6kb3MCEmXrQxkH7VrzR3dDKe58Ldf",
      "feeSettlementNote": "100% of fee is collected on origin chain (sol) to ZkPay Treasury. Partner 50% share is converted to USD at the live CoinGecko rate upon swap settlement and credited to the Partner Portal balance ($1.00 min withdrawal)."
    }
  }
}
\`\`\`

---

## 4. GET /api/v1/swap/status?depositAddress={address}
Polls real-time swap execution state by \`order.deposit.address\` (also accepts \`?address=...\`).
Rate limit: 60 req/min (IP) · 240 req/min (API Key).

### Normalized \`status\` Lifecycle Enum
- \`"pending"\` — Awaiting deposit on origin chain (continue polling every 2–5s).
- \`"processing"\` — Deposit detected / confirmed / forwarding / paying out (continue polling).
- \`"settled"\` — Terminal success: destination tokens delivered (\`destinationTxHash\` & \`settledAmount\` populated).
- \`"refunded"\` — Terminal refund: funds returned to origin \`refundTo\` address.
- \`"failed"\` — Terminal failure: swap could not be fulfilled.
- \`"expired"\` — Terminal expiry: deposit window elapsed with no deposit.

### 200 Response Schema
Note: \`depositedAmount\` and \`settledAmount\` are plain human decimal strings without ticker symbols (e.g. \`"1"\`, \`"137.2"\`), or \`null\` before settlement.
\`\`\`json
{
  "success": true,
  "depositAddress": "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
  "status": "settled",
  "rawStatus": "SETTLED",
  "depositedAmount": "1",
  "settledAmount": "137.2",
  "destinationTxHash": "0x9f8e7d6c5b4a392817263544556677889900aabbccddeeff0011223344556677",
  "destinationExplorerUrl": "https://basescan.org/tx/0x9f8e7d6c5b4a392817263544556677889900aabbccddeeff0011223344556677",
  "originTxHash": "5KtPn1LGuxhFiwjxErkxTb7Xw8xL2nV6pZ9qR3sT4uV5",
  "forwardTxHash": "5KtPn1LGuxhFiwjxErkxTb7Xw8xL2nV6pZ9qR3sT4uV5",
  "splitFeeTxHash": null,
  "feeNote": null,
  "error": null,
  "updatedAt": "2026-12-06T12:12:05.000Z"
}
\`\`\`

---

## Atomic Units Conversion Table
| Asset | Chain                 | Decimals | 1 Token (Atomic)     | ~$0.05 Minimum        |
|-------|-----------------------|----------|----------------------|-----------------------|
| SOL   | sol                   | 9        | 1000000000           | 250000 (~0.00025 SOL) |
| USDC  | base/eth/sol/polygon  | 6        | 1000000              | 50000 ($0.05 USDC)    |
| USDT  | polygon/eth/sol/tron  | 6        | 1000000              | 50000 ($0.05 USDT)    |
| BTC   | btc                   | 8        | 100000000            | 50 (~0.0000005 BTC)   |
| ETH   | eth/base              | 18       | 1000000000000000000  | 20000000000000        |
| BNB   | bsc                   | 18       | 1000000000000000000  | 50000000000000        |
| LTC   | ltc                   | 8        | 100000000            | 50000 (~0.0005 LTC)   |
| TRX   | tron                  | 6        | 1000000              | 100000 (~0.1 TRX)     |`;

export const ENDPOINTS: Endpoint[] = [
  // ─── 01. SWAP: Supported Swap Tokens ───
  {
    method: "GET",
    path: "/api/v1/swap/tokens?chain=sol",
    title: "Supported Swap Tokens",
    category: "swap",
    rateLimit: "60 req/min (IP) · 300 req/min (API Key)",
    description:
      "Returns curated supported tokens across active blockchains. Tokens can be used as either origin (fromAsset) or destination (toAsset). Filter by ?chain=base|sol|eth|btc|tron|bsc|ltc|polygon.",
    parameters: [
      {
        name: "chain",
        type: "string",
        location: "query",
        required: false,
        description:
          "Filter tokens by blockchain: 'base', 'sol', 'eth', 'btc', 'tron', 'bsc', 'ltc', 'polygon'. If omitted, returns all curated tokens.",
        example: "sol",
      },
      {
        name: "X-API-Key",
        type: "string",
        location: "header",
        required: false,
        description: "Partner API key (optional, raises rate limit from 60 req/min to 300 req/min). Also accepts 'Authorization: Bearer <key>'.",
        example: "zkpay_live_secret_key",
      },
    ],
    response: {
      success: true,
      count: 15,
      tokens: [
        { assetId: "zkp:sol:SOL", symbol: "SOL", name: "Solana", blockchain: "sol", decimals: 9, priceUsd: 140.25 },
        {
          assetId: "zkp:base:USDC",
          symbol: "USDC",
          name: "USDC (Base)",
          blockchain: "base",
          decimals: 6,
          contractAddress: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
          priceUsd: 1,
        },
        { assetId: "zkp:btc:BTC", symbol: "BTC", name: "Bitcoin", blockchain: "btc", decimals: 8, priceUsd: 96500 },
        { assetId: "zkp:eth:ETH", symbol: "ETH", name: "Ethereum", blockchain: "eth", decimals: 18, priceUsd: 3620 },
        { assetId: "zkp:ltc:LTC", symbol: "LTC", name: "Litecoin", blockchain: "ltc", decimals: 8, priceUsd: 82.4 },
      ],
    },
    responseFields: [
      { field: "success", type: "boolean", description: "Always true on HTTP 200." },
      { field: "count", type: "number", description: "Number of returned token definitions." },
      { field: "tokens[].assetId", type: "string", description: "Canonical ZkPay asset identifier (e.g. 'zkp:sol:SOL', 'zkp:base:USDC')." },
      { field: "tokens[].symbol", type: "string", description: "Uppercase ticker symbol (e.g. 'SOL', 'USDC', 'USDT', 'LTC')." },
      { field: "tokens[].name", type: "string", description: "Display name including network label." },
      { field: "tokens[].blockchain", type: "string", description: "Canonical chain identifier ('btc', 'eth', 'base', 'polygon', 'sol', 'bsc', 'tron', 'ltc')." },
      { field: "tokens[].decimals", type: "number", description: "Token base decimals used to convert human amounts into atomic integer units." },
      { field: "tokens[].contractAddress", type: "string | undefined", description: "Token contract/mint address for ERC-20/SPL/TRC-20 assets; omitted for native coins." },
      { field: "tokens[].priceUsd", type: "number | undefined", description: "Indicative live USD spot price when available." },
    ],
    codeExamples: {
      curl: `# Filter supported swap tokens by blockchain (base, sol, eth, btc, tron, bsc, ltc, polygon)
curl -X GET "https://zkpay.top/api/v1/swap/tokens?chain=sol" \\
  -H "Accept: application/json"

# Or query all supported cross-chain tokens with API Key:
curl -X GET "https://zkpay.top/api/v1/swap/tokens" \\
  -H "X-API-Key: zkpay_live_your_secret_key"`,
      js: `// Query supported swap tokens (filter by chain: sol, base, eth, btc, tron, bsc, ltc, polygon)
const chain = "sol";
const res = await fetch(\`https://zkpay.top/api/v1/swap/tokens?chain=\${chain}\`, {
  headers: { "X-API-Key": "YOUR_ZKPAY_API_KEY" }
});
const { tokens } = await res.json();
tokens.forEach(t => console.log(\`\${t.symbol} on \${t.blockchain} (\${t.decimals} decimals) -> \${t.assetId}\`));`,
      python: `import requests

params = {"chain": "sol"}  # "base", "sol", "eth", "btc", "tron", "bsc", "ltc", "polygon"
headers = {"X-API-Key": "YOUR_ZKPAY_API_KEY"}

response = requests.get("https://zkpay.top/api/v1/swap/tokens", params=params, headers=headers)
data = response.json()
for token in data.get("tokens", []):
    print(f"{token['symbol']} ({token['blockchain']}) - Decimals: {token['decimals']}")`,
      telegram: `// Node.js Telegram Bot Example (telegraf) - List Swap Tokens
bot.command('tokens', async (ctx) => {
  const chain = (ctx.message.text.split(' ')[1] || '').toLowerCase();
  const url = chain ? \`https://zkpay.top/api/v1/swap/tokens?chain=\${chain}\` : 'https://zkpay.top/api/v1/swap/tokens';

  const res = await fetch(url);
  const data = await res.json();

  if (!data.success || !data.tokens?.length) {
    return ctx.reply('❌ No tokens found. Supported chains: base, sol, eth, btc, tron, bsc, ltc, polygon');
  }

  const list = data.tokens.slice(0, 8).map(t =>
    \`• *\${t.symbol}* (\${t.name}) — \\\`\${t.blockchain}\\\` [\${t.decimals} dec]\`
  ).join('\\n');

  await ctx.reply(
    \`🪙 *Supported Swap Tokens (\${chain ? chain.toUpperCase() : 'All Chains'})*\\n\\n\${list}\\n\\n\` +
    \`_Total assets available: \${data.count}_\`,
    { parse_mode: 'Markdown' }
  );
});`,
    },
  },

  // ─── 02. SWAP: Get Swap Quote (Dry Run) ───
  {
    method: "GET",
    alsoAcceptsMethod: "POST",
    path: "/api/v1/swap/quote?fromAsset=SOL&chain=sol&toAsset=USDC&destinationChain=base&amount=1000000000&totalFeeBps=200&slippageBps=100",
    title: "Get Swap Quote (Dry Run)",
    category: "swap",
    rateLimit: "30 req/min (IP) · 120 req/min (API Key)",
    description:
      "Preview real-time crypto-to-crypto pricing, guaranteed minimum output, and transparent 50/50 partner fee breakdown (accepts GET query params or POST JSON body). Pass your X-API-Key header to preview your exact 50% partner fee split. On fee-share chains (Base, Polygon, Solana SOL, Litecoin LTC, BSC BNB), fees are collected on-chain and 50% is credited in USD on settlement. Direct routes (Ethereum L1, Bitcoin, Tron) run with 0% platform fee.",
    parameters: [
      {
        name: "fromAsset",
        type: "string",
        location: "query",
        required: true,
        description: "Source token symbol (e.g. 'SOL', 'USDC', 'USDT', 'LTC', 'ETH', 'BTC') or ZkPay assetId ('zkp:sol:SOL'). Alias: 'originAsset'.",
        example: "SOL",
      },
      {
        name: "amount",
        type: "string",
        location: "query",
        required: true,
        description:
          "Input swap amount as an integer string in raw atomic units (e.g. '1000000000' for 1 SOL, '1000000' for 1 USDC).",
        example: "1000000000",
      },
      {
        name: "chain",
        type: "string",
        location: "query",
        required: false,
        description: "Source blockchain: 'sol', 'base', 'polygon', 'ltc', 'bsc', 'eth', 'btc', 'tron'. Aliases: 'originChain', 'fromChain'.",
        example: "sol",
      },
      {
        name: "toAsset",
        type: "string",
        location: "query",
        required: false,
        description: "Destination token symbol (e.g. 'USDC', 'SOL') or 'zkp:*' assetId. Alias: 'destinationAsset'. Defaults to 'zkp:base:USDC'.",
        example: "USDC",
      },
      {
        name: "destinationChain",
        type: "string",
        location: "query",
        required: false,
        description:
          "Destination blockchain ('sol', 'base', 'polygon', 'ltc', 'bsc', 'eth', 'btc', 'tron'). Alias: 'toChain'. Defaults to 'base'.",
        example: "base",
      },
      {
        name: "totalFeeBps",
        type: "number",
        location: "query",
        required: false,
        description:
          "Custom fee in basis points (range: 170 to 450 bps, default 200 for 2.00%). Split 50/50 between Partner and ZkPay when X-API-Key is passed. Alias: 'feeBps'.",
        example: "200",
      },
      {
        name: "slippageBps",
        type: "number",
        location: "query",
        required: false,
        description: "Slippage tolerance in basis points (range: 10 to 500 bps, default 100 for 1.00%).",
        example: "100",
      },
      {
        name: "recipient",
        type: "string",
        location: "query",
        required: false,
        description: "Optional destination wallet address; strictly validated against destinationChain if supplied.",
        example: "0x742d35Cc6634C0532925a3b844Bc454e4438f44e",
      },
      {
        name: "refundTo",
        type: "string",
        location: "query",
        required: false,
        description: "Optional origin refund wallet address; strictly validated against origin chain if supplied.",
        example: "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU",
      },
      {
        name: "X-API-Key",
        type: "string",
        location: "header",
        required: false,
        description:
          "Partner API key (recommended so quote.feeBreakdown reflects your 50/50 partner fee split and 120 req/min limit). Also accepts 'Authorization: Bearer <key>'.",
        example: "zkpay_live_secret_key",
      },
    ],
    response: {
      success: true,
      quote: {
        quoteId: "q_1765019200000",
        swapType: "FLEX_INPUT",
        originAsset: "zkp:sol:SOL",
        destinationAsset: "zkp:base:USDC",
        totalAmountIn: "1000000000",
        netSwapAmount: "980000000",
        feeAmount: "20000000",
        amountIn: "980000000",
        amountInFormatted: "0.98",
        amountOut: "137200000",
        amountOutFormatted: "137.2",
        minAmountOut: "135828000",
        minAmountOutFormatted: "135.828",
        executionPlan: {
          isDirectRoute: false,
          type: "UPFRONT_FEE_SPLIT",
          totalAmountIn: "1000000000",
          netSwapAmount: "980000000",
          feeAmount: "20000000",
          feeAsset: "zkp:sol:SOL",
          treasuryAddress: "Gpn7iW3zAMt2UXZ6kb3MCEmXrQxkH7VrzR3dDKe58Ldf",
          partnerFeeRecipient: "0x742d35Cc6634C0532925a3b844Bc454e4438f44e",
          depositAddress: null,
          transfers: [
            {
              purpose: "PLATFORM_FEE",
              recipient: "Gpn7iW3zAMt2UXZ6kb3MCEmXrQxkH7VrzR3dDKe58Ldf",
              amount: "20000000",
            },
            {
              purpose: "SWAP_DEPOSIT",
              recipient: null,
              amount: "980000000",
            },
          ],
        },
        feeBreakdown: {
          isDirectRoute: false,
          networkProtocolFeeBps: 25,
          totalCustomFeeBps: 200,
          feeAmount: "20000000",
          fixedFeeAmount: "0",
          zkpayFeeAmount: "10000000",
          partnerFeeAmount: "10000000",
          split: {
            zkpayFeeBps: 100,
            partnerFeeBps: 100,
            partnerFeeRecipient: "0x742d35Cc6634C0532925a3b844Bc454e4438f44e",
            treasuryAddress: "Gpn7iW3zAMt2UXZ6kb3MCEmXrQxkH7VrzR3dDKe58Ldf",
          },
          totalDeductionsBps: 225,
          feeSettlementNote:
            "100% of fee is collected on origin chain (sol) to ZkPay Treasury. Partner 50% share is converted to USD at the live CoinGecko rate upon swap settlement and credited to the Partner Portal balance ($1.00 min withdrawal).",
        },
        slippageBps: 100,
        timeEstimateSeconds: 30,
        expiresAt: "2026-12-06T12:30:00.000Z",
      },
    },
    responseFields: [
      { field: "success", type: "boolean", description: "true when quote succeeds; false on 4xx/5xx error." },
      { field: "quote.quoteId", type: "string", description: "Unique quote correlation identifier." },
      { field: "quote.swapType", type: "\"FLEX_INPUT\"", description: "Proportional execution mode allowing minor deposit variances." },
      { field: "quote.originAsset", type: "string", description: "Resolved ZkPay origin asset ID (e.g. 'zkp:sol:SOL')." },
      { field: "quote.destinationAsset", type: "string", description: "Resolved ZkPay destination asset ID (e.g. 'zkp:base:USDC')." },
      { field: "quote.totalAmountIn", type: "string", description: "Gross user deposit amount in origin atomic units." },
      { field: "quote.netSwapAmount", type: "string", description: "Net origin atomic units swapped after feeAmount deduction." },
      { field: "quote.feeAmount", type: "string", description: "Total platform + partner fee in origin atomic units." },
      { field: "quote.amountIn", type: "string", description: "Quoted swap input in origin atomic units (matches netSwapAmount)." },
      { field: "quote.amountInFormatted", type: "string", description: "Human-readable decimal string of net swap input (e.g. '0.98')." },
      { field: "quote.amountOut", type: "string", description: "Estimated destination output in destination atomic units." },
      { field: "quote.amountOutFormatted", type: "string", description: "Human-readable decimal string of estimated output (e.g. '137.2')." },
      { field: "quote.minAmountOut", type: "string", description: "Minimum output after slippageBps in destination atomic units." },
      { field: "quote.minAmountOutFormatted", type: "string", description: "Human-readable decimal string of guaranteed minimum output." },
      { field: "quote.executionPlan", type: "object", description: "Routing descriptor ('UPFRONT_FEE_SPLIT' or 'DIRECT_DEPOSIT') and atomic transfer legs." },
      { field: "quote.feeBreakdown", type: "object", description: "Complete fee math: totalCustomFeeBps, fixedFeeAmount, zkpayFeeAmount, partnerFeeAmount, networkProtocolFeeBps, totalDeductionsBps, and split." },
      { field: "quote.slippageBps", type: "number", description: "Applied slippage tolerance in basis points (10..500)." },
      { field: "quote.timeEstimateSeconds", type: "number", description: "Estimated cross-chain settlement duration in seconds." },
      { field: "quote.expiresAt", type: "string", description: "ISO-8601 quote expiration timestamp." },
    ],
    errorResponse: {
      success: false,
      error: "AMOUNT_BELOW_MINIMUM",
      message: "Amount is below solver bridge threshold. Minimum required is 250000 atomic units.",
      minAmountRequired: "250000",
    },
    codeExamples: {
      curl: `# GET request for Solana to Base USDC swap with 50/50 partner fee share:
curl -X GET "https://zkpay.top/api/v1/swap/quote?fromAsset=SOL&chain=sol&toAsset=USDC&destinationChain=base&amount=1000000000&totalFeeBps=200&slippageBps=100" \\
  -H "X-API-Key: zkpay_live_your_secret_key" \\
  -H "Accept: application/json"`,
      js: `// Calculate swap quote with 50/50 partner fee split and atomic units
const query = new URLSearchParams({
  fromAsset: "SOL",
  chain: "sol",
  toAsset: "USDC",
  destinationChain: "base",
  amount: "1000000000", // 1 SOL in lamports
  totalFeeBps: "200",   // 2.00% total fee (50% credited in USD to Partner, 50% to ZkPay)
  slippageBps: "100"
});

const res = await fetch(\`https://zkpay.top/api/v1/swap/quote?\${query}\`, {
  headers: {
    "Accept": "application/json",
    "X-API-Key": "YOUR_ZKPAY_API_KEY"
  }
});
const { quote } = await res.json();
console.log(\`Estimated: \${quote.amountOutFormatted} USDC (Min: \${quote.minAmountOutFormatted} USDC)\`);`,
      python: `import requests

params = {
    "fromAsset": "SOL",
    "chain": "sol",
    "toAsset": "USDC",
    "destinationChain": "base",
    "amount": "1000000000",  # Atomic units integer string
    "totalFeeBps": 200,
    "slippageBps": 100
}
headers = {"X-API-Key": "YOUR_ZKPAY_API_KEY"}
response = requests.get("https://zkpay.top/api/v1/swap/quote", params=params, headers=headers)
data = response.json()
q = data["quote"]
print(f"Est Output: {q['amountOutFormatted']} USDC (Est Time: {q['timeEstimateSeconds']}s)")`,
      telegram: `// Node.js Telegram Bot Example (telegraf) - Cross-Chain Swap Quote Preview
bot.command('swapquote', async (ctx) => {
  const [from, to, amountHuman] = ctx.message.text.split(' ').slice(1);
  if (!from || !to || !amountHuman) {
    return ctx.reply('Usage: /swapquote <fromAsset> <toAsset> <amount>\\nExample: /swapquote SOL USDC 1.0');
  }

  const atomic = (BigInt(Math.round(Number(amountHuman) * 1e6)) * BigInt(1e3)).toString();
  const query = new URLSearchParams({
    fromAsset: from.toUpperCase(),
    chain: from.toLowerCase(),
    toAsset: to.toUpperCase(),
    destinationChain: 'base',
    amount: atomic,
    totalFeeBps: '200',
    slippageBps: '100'
  });

  const res = await fetch(\`https://zkpay.top/api/v1/swap/quote?\${query}\`, {
    headers: { 'X-API-Key': process.env.ZKPAY_API_KEY }
  });
  const data = await res.json();
  if (!data.success) return ctx.reply(\`❌ \${data.message || data.error}\`);

  const q = data.quote;
  await ctx.reply(
    \`🔄 *Live Swap Rate Quote*\\n\\n\` +
    \`• *Deposit:* \${amountHuman} \${from.toUpperCase()}\\n\` +
    \`• *Estimated Output:* *\${q.amountOutFormatted} \${to.toUpperCase()}*\\n\` +
    \`• *Guaranteed Minimum:* \${q.minAmountOutFormatted} \${to.toUpperCase()}\\n\` +
    \`• *Est. Settlement Time:* ~\${q.timeEstimateSeconds}s\`,
    { parse_mode: 'Markdown' }
  );
});`,
    },
  },

  // ─── 03. SWAP: Create Swap Order ───
  {
    method: "POST",
    path: "/api/v1/swap/create",
    title: "Create Swap Order",
    category: "swap",
    rateLimit: "10 req/min (IP) · 60 req/min (API Key)",
    description:
      "Commits a cross-chain crypto-to-crypto swap order and generates a single-use deposit address (order.deposit.address). Authenticate with X-API-Key to attribute the swap to your Partner account and activate the 50/50 USD fee split upon settlement.",
    parameters: [
      {
        name: "fromAsset",
        type: "string",
        location: "body",
        required: true,
        description: "Source token symbol (e.g. 'SOL', 'USDC', 'USDT', 'LTC', 'ETH', 'BTC') or 'zkp:*' assetId. Alias: 'originAsset'.",
        example: "SOL",
      },
      {
        name: "amount",
        type: "string",
        location: "body",
        required: true,
        description: "Amount to swap as an integer string in raw atomic units (e.g. '1000000000' for 1 SOL).",
        example: "1000000000",
      },
      {
        name: "recipient",
        type: "string",
        location: "body",
        required: true,
        description: "User's destination-chain wallet address to receive the swapped tokens.",
        example: "0x742d35Cc6634C0532925a3b844Bc454e4438f44e",
      },
      {
        name: "chain",
        type: "string",
        location: "body",
        required: false,
        description:
          "Source blockchain ('sol', 'base', 'polygon', 'ltc', 'bsc', 'eth', 'btc', 'tron'). Aliases: 'originChain', 'fromChain'.",
        example: "sol",
      },
      {
        name: "toAsset",
        type: "string",
        location: "body",
        required: false,
        description: "Target token symbol or 'zkp:*' assetId. Defaults to 'zkp:base:USDC' if omitted.",
        example: "USDC",
      },
      {
        name: "destinationChain",
        type: "string",
        location: "body",
        required: false,
        description:
          "Target blockchain ('sol', 'base', 'polygon', 'ltc', 'bsc', 'eth', 'btc', 'tron'). Defaults to 'base' if omitted.",
        example: "base",
      },
      {
        name: "refundTo",
        type: "string",
        location: "body",
        required: false,
        description: "User's origin-chain address for automatic refund if the order expires or cannot be fulfilled (strongly recommended on non-EVM chains).",
        example: "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU",
      },
      {
        name: "totalFeeBps",
        type: "number",
        location: "body",
        required: false,
        description:
          "Custom partner fee in basis points (range: 170 to 450 bps, default 200 for 2.00%). Split 50/50 between Partner and ZkPay.",
        example: "200",
      },
      {
        name: "slippageBps",
        type: "number",
        location: "body",
        required: false,
        description: "Slippage tolerance in basis points (range: 10 to 500 bps, default 100).",
        example: "100",
      },
      {
        name: "X-API-Key",
        type: "string",
        location: "header",
        required: true,
        description:
          "Partner API key for order tracking and automatic 50/50 USD fee attribution. Also accepts 'Authorization: Bearer <key>'.",
        example: "zkpay_live_secret_key",
      },
    ],
    body: {
      fromAsset: "SOL",
      chain: "sol",
      toAsset: "USDC",
      destinationChain: "base",
      amount: "1000000000",
      recipient: "0x742d35Cc6634C0532925a3b844Bc454e4438f44e",
      refundTo: "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU",
      totalFeeBps: 200,
      slippageBps: 100,
    },
    response: {
      success: true,
      order: {
        swapId: "swp_1765019200000_a1b2c3d4e5f6",
        swapType: "FLEX_INPUT",
        status: "PENDING_DEPOSIT",
        deposit: {
          address: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
          memo: null,
          amount: "1",
          swapType: "FLEX_INPUT",
          deadline: "2026-12-06T12:30:00.000Z",
        },
        settlement: {
          recipient: "0x742d35Cc6634C0532925a3b844Bc454e4438f44e",
          destinationAsset: "zkp:base:USDC",
          estimatedAmountOut: "137.2",
          minAmountOut: "135.828",
          timeEstimateSeconds: 30,
        },
        executionPlan: {
          isDirectRoute: false,
          type: "UPFRONT_FEE_SPLIT",
          totalAmountIn: "1000000000",
          netSwapAmount: "980000000",
          feeAmount: "20000000",
          feeAsset: "zkp:sol:SOL",
          treasuryAddress: "Gpn7iW3zAMt2UXZ6kb3MCEmXrQxkH7VrzR3dDKe58Ldf",
          partnerFeeRecipient: "0x742d35Cc6634C0532925a3b844Bc454e4438f44e",
          depositAddress: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
          transfers: [
            {
              purpose: "PLATFORM_FEE",
              recipient: "Gpn7iW3zAMt2UXZ6kb3MCEmXrQxkH7VrzR3dDKe58Ldf",
              amount: "20000000",
            },
            {
              purpose: "SWAP_DEPOSIT",
              recipient: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
              amount: "980000000",
            },
          ],
        },
        feeSplit: {
          isDirectRoute: false,
          totalCustomFeeBps: 200,
          feeAmount: "20000000",
          fixedFeeAmount: "0",
          zkpayFeeAmount: "10000000",
          partnerFeeAmount: "10000000",
          zkpayFeeBps: 100,
          partnerFeeBps: 100,
          partnerFeeRecipient: "0x742d35Cc6634C0532925a3b844Bc454e4438f44e",
          networkProtocolFeeBps: 25,
          totalDeductionsBps: 225,
          treasuryAddress: "Gpn7iW3zAMt2UXZ6kb3MCEmXrQxkH7VrzR3dDKe58Ldf",
          feeSettlementNote:
            "100% of fee is collected on origin chain (sol) to ZkPay Treasury. Partner 50% share is converted to USD at the live CoinGecko rate upon swap settlement and credited to the Partner Portal balance ($1.00 min withdrawal).",
        },
      },
    },
    responseFields: [
      { field: "success", type: "boolean", description: "true when order creation succeeds." },
      { field: "order.swapId", type: "string", description: "Unique ZkPay swap order ID (e.g. 'swp_...')." },
      { field: "order.status", type: "\"PENDING_DEPOSIT\"", description: "Initial order state prior to user deposit." },
      { field: "order.deposit.address", type: "string", description: "Single-use source-chain deposit address (also pass this to /api/v1/swap/status)." },
      { field: "order.deposit.memo", type: "string | null", description: "Optional destination tag/memo when required by chain, else null." },
      { field: "order.deposit.amount", type: "string", description: "Human-readable deposit amount string (e.g. '1')." },
      { field: "order.deposit.deadline", type: "string", description: "ISO-8601 deposit window expiration timestamp." },
      { field: "order.settlement", type: "object", description: "Recipient, destinationAsset ('zkp:*'), estimatedAmountOut, minAmountOut, and timeEstimateSeconds." },
      { field: "order.executionPlan", type: "object", description: "Atomic totalAmountIn, netSwapAmount, feeAmount, depositAddress, and transfer breakdown." },
      { field: "order.feeSplit", type: "object", description: "Locked bps & atomic fee split (zkpayFeeAmount, partnerFeeAmount, fixedFeeAmount)." },
    ],
    errorResponse: {
      success: false,
      error: "INVALID_RECIPIENT",
      message: "Destination recipient address is invalid for the target blockchain.",
    },
    codeExamples: {
      curl: `curl -X POST "https://zkpay.top/api/v1/swap/create" \\
  -H "X-API-Key: zkpay_live_your_secret_key" \\
  -H "Content-Type: application/json" \\
  -d '{
    "fromAsset": "SOL",
    "chain": "sol",
    "toAsset": "USDC",
    "destinationChain": "base",
    "amount": "1000000000",
    "recipient": "0x742d35Cc6634C0532925a3b844Bc454e4438f44e",
    "refundTo": "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU",
    "totalFeeBps": 200,
    "slippageBps": 100
  }'`,
      js: `// Commit cross-chain swap order and obtain a single-use deposit address
const res = await fetch("https://zkpay.top/api/v1/swap/create", {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    "X-API-Key": "YOUR_ZKPAY_API_KEY"
  },
  body: JSON.stringify({
    fromAsset: "SOL",
    chain: "sol",
    toAsset: "USDC",
    destinationChain: "base",
    amount: "1000000000", // 1 SOL in lamports
    recipient: "0x742d35Cc6634C0532925a3b844Bc454e4438f44e",
    refundTo: "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU",
    totalFeeBps: 200,
    slippageBps: 100
  })
});
const data = await res.json();
console.log("Deposit to:", data.order.deposit.address, "Amount:", data.order.deposit.amount);`,
      python: `import requests

payload = {
    "fromAsset": "SOL",
    "chain": "sol",
    "toAsset": "USDC",
    "destinationChain": "base",
    "amount": "1000000000",
    "recipient": "0x742d35Cc6634C0532925a3b844Bc454e4438f44e",
    "refundTo": "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU",
    "totalFeeBps": 200,
    "slippageBps": 100
}
headers = {
    "Content-Type": "application/json",
    "X-API-Key": "YOUR_ZKPAY_API_KEY"
}
response = requests.post("https://zkpay.top/api/v1/swap/create", json=payload, headers=headers)
data = response.json()
print("Deposit Address:", data["order"]["deposit"]["address"])`,
      telegram: `// Node.js Telegram Bot Example (telegraf) - Initiate Live Swap Order
bot.command('swap', async (ctx) => {
  const [from, to, amountHuman, recipient] = ctx.message.text.split(' ').slice(1);
  if (!from || !to || !amountHuman || !recipient) {
    return ctx.reply('Usage: /swap <from> <to> <amount> <recipientAddress>');
  }

  const atomicAmount = (BigInt(Math.round(Number(amountHuman) * 1e6)) * BigInt(1e3)).toString();
  const res = await fetch('https://zkpay.top/api/v1/swap/create', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-API-Key': process.env.ZKPAY_API_KEY
    },
    body: JSON.stringify({
      fromAsset: from.toUpperCase(),
      chain: from.toLowerCase(),
      toAsset: to.toUpperCase(),
      destinationChain: 'base',
      amount: atomicAmount,
      recipient,
      totalFeeBps: 200,
      slippageBps: 100
    })
  });
  const data = await res.json();
  if (!data.success) return ctx.reply(\`❌ Swap creation failed: \${data.message || data.error}\`);

  const ord = data.order;
  await ctx.reply(
    \`📥 *Swap Order Created*\\n\\n\` +
    \`Deposit *\${ord.deposit.amount} \${from.toUpperCase()}* to:\\n\\\`\${ord.deposit.address}\\\`\\n\\n\` +
    \`• *Estimated Output:* ~\${ord.settlement.estimatedAmountOut} \${to.toUpperCase()}\`,
    { parse_mode: 'Markdown' }
  );
});`,
    },
  },

  // ─── 04. SWAP: Track Swap Status ───
  {
    method: "GET",
    path: "/api/v1/swap/status?depositAddress=9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
    title: "Track Swap Status",
    category: "swap",
    rateLimit: "60 req/min (IP) · 240 req/min (API Key)",
    description:
      "Polls real-time swap execution across origin and destination chains by depositAddress. Returns normalized status ('pending' → 'processing' → 'settled' | 'failed' | 'refunded' | 'expired') alongside rawStatus, plain numeric depositedAmount/settledAmount strings, and sanitized block explorer links.",
    parameters: [
      {
        name: "depositAddress",
        type: "string",
        location: "query",
        required: true,
        description: "Single-use deposit address returned in order.deposit.address by /api/v1/swap/create. Alias: 'address'.",
        example: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
      },
      {
        name: "X-API-Key",
        type: "string",
        location: "header",
        required: false,
        description: "Partner API key (optional, raises polling rate limit from 60 req/min to 240 req/min). Also accepts 'Authorization: Bearer <key>'.",
        example: "zkpay_live_secret_key",
      },
    ],
    response: {
      success: true,
      depositAddress: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
      status: "settled",
      rawStatus: "SETTLED",
      depositedAmount: "1",
      settledAmount: "137.2",
      destinationTxHash: "0x9f8e7d6c5b4a392817263544556677889900aabbccddeeff0011223344556677",
      destinationExplorerUrl:
        "https://basescan.org/tx/0x9f8e7d6c5b4a392817263544556677889900aabbccddeeff0011223344556677",
      originTxHash: "5KtPn1LGuxhFiwjxErkxTb7Xw8xL2nV6pZ9qR3sT4uV5",
      forwardTxHash: "5KtPn1LGuxhFiwjxErkxTb7Xw8xL2nV6pZ9qR3sT4uV5",
      splitFeeTxHash: null,
      feeNote: null,
      error: null,
      updatedAt: "2026-12-06T12:12:05.000Z",
    },
    responseFields: [
      { field: "success", type: "boolean", description: "true when status lookup succeeds; false on 4xx/5xx error." },
      { field: "depositAddress", type: "string", description: "Single-use deposit address queried." },
      {
        field: "status",
        type: "\"pending\" | \"processing\" | \"settled\" | \"failed\" | \"refunded\" | \"expired\"",
        description: "Normalized lifecycle state. Stop polling once 'settled', 'failed', 'refunded', or 'expired'.",
      },
      {
        field: "rawStatus",
        type: "string",
        description: "Granular engine state (e.g. 'PENDING_DEPOSIT', 'DETECTED', 'PAYING_OUT', 'FORWARDING', 'FORWARDED', 'PROCESSING', 'SETTLED', 'SUCCESS', 'REFUNDED', 'FAILED', 'EXPIRED').",
      },
      {
        field: "depositedAmount",
        type: "string | null",
        description: "Human decimal string of origin deposit without ticker symbol (e.g. '1'), or null before deposit.",
      },
      {
        field: "settledAmount",
        type: "string | null",
        description: "Human decimal string of destination tokens delivered without ticker symbol (e.g. '137.2'), or null until settled.",
      },
      { field: "destinationTxHash", type: "string | null", description: "Destination-chain payout transaction hash once settled, else null." },
      { field: "destinationExplorerUrl", type: "string | null", description: "Verified HTTPS block explorer URL for destinationTxHash, else null." },
      { field: "originTxHash", type: "string | null", description: "Origin-chain deposit/sweep transaction hash when observed, else null." },
      { field: "forwardTxHash", type: "string | null", description: "Proxy forward/sweep transaction hash on fee-share routes, else null." },
      { field: "splitFeeTxHash", type: "string | null", description: "Separate fee-split transaction hash when applicable, else null." },
      { field: "feeNote", type: "string | null", description: "Optional fee-routing audit note, else null." },
      { field: "error", type: "string | null", description: "Diagnostic reason if failed, refunded, or retrying, else null." },
      { field: "updatedAt", type: "string", description: "ISO-8601 timestamp of the status snapshot." },
    ],
    errorResponse: {
      success: false,
      error: "Missing required query parameter: 'depositAddress'.",
    },
    codeExamples: {
      curl: `curl -X GET "https://zkpay.top/api/v1/swap/status?depositAddress=9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin" \\
  -H "X-API-Key: zkpay_live_your_secret_key"`,
      js: `// Poll real-time swap execution state across chains
const depositAddress = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const res = await fetch(\`https://zkpay.top/api/v1/swap/status?depositAddress=\${depositAddress}\`, {
  headers: { "X-API-Key": "YOUR_ZKPAY_API_KEY" }
});
const data = await res.json();
console.log(\`Swap Status: \${data.status} (raw: \${data.rawStatus})\`);
if (data.status === "settled") {
  console.log(\`Delivered: \${data.settledAmount} | Tx: \${data.destinationExplorerUrl}\`);
}`,
      python: `import requests

params = {"depositAddress": "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin"}
headers = {"X-API-Key": "YOUR_ZKPAY_API_KEY"}

response = requests.get("https://zkpay.top/api/v1/swap/status", params=params, headers=headers)
data = response.json()
print(f"Status: {data.get('status')} | Settled: {data.get('settledAmount')} | Tx: {data.get('destinationTxHash')}")`,
      telegram: `// Node.js Telegram Bot Example (telegraf) - Track Swap Order Execution
bot.command('swapstatus', async (ctx) => {
  const depositAddress = ctx.message.text.split(' ')[1];
  if (!depositAddress) return ctx.reply('Usage: /swapstatus <depositAddress>');

  const res = await fetch(\`https://zkpay.top/api/v1/swap/status?depositAddress=\${depositAddress}\`, {
    headers: { 'X-API-Key': process.env.ZKPAY_API_KEY }
  });
  const data = await res.json();
  if (!data.success) return ctx.reply(\`❌ \${data.message || data.error || 'Status query failed'}\`);

  await ctx.reply(
    \`🛰️ *Swap Status:* \${data.status.toUpperCase()}\\n\` +
    \`• *Deposited:* \${data.depositedAmount || 'Awaiting deposit'}\\n\` +
    (data.settledAmount ? \`• *Delivered:* \${data.settledAmount}\\n\` : '') +
    (data.destinationExplorerUrl ? \`• [View Payout Tx](\${data.destinationExplorerUrl})\` : ''),
    { parse_mode: 'Markdown' }
  );
});`,
    },
  },
];
