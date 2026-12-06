import { corsJson, corsOptions } from "@/lib/server/cors";
import { ENDPOINTS, SWAP_API_PROMPT } from "@/app/docs/endpointsData";

export const dynamic = "force-dynamic";

const TEXT_CORS_HEADERS = {
  "Content-Type": "text/plain; charset=utf-8",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-API-Key",
};

/**
 * GET /api/v1/swap
 *
 * Discovery & full schema specification endpoint for ZkPay Cross-Chain Swap API.
 * - Default JSON: returns complete request parameters, response field schemas, and samples for tokens, quote, create, and status.
 * - ?format=text (or ?format=markdown, or Accept: text/markdown): returns plain-text LLM/developer integration specification.
 */
export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const fmt = (searchParams.get("format") || "").toLowerCase();
  const accept = (req.headers.get("accept") || "").toLowerCase();

  if (
    fmt === "text" ||
    fmt === "txt" ||
    fmt === "md" ||
    fmt === "markdown" ||
    (accept.includes("text/markdown") && !accept.includes("application/json"))
  ) {
    return new Response(SWAP_API_PROMPT, { status: 200, headers: TEXT_CORS_HEADERS });
  }

  const [tokensEp, quoteEp, createEp, statusEp] = ENDPOINTS;

  return corsJson({
    success: true,
    name: "ZkPay Cross-Chain Swap API",
    version: "v1",
    engine: "ZkPay Solver Network",
    supportedChains: ["btc", "eth", "base", "sol", "bsc", "tron", "ltc", "polygon"],
    temporarilyDisabledChains: ["arb"],
    statusLifecycle: ["pending", "processing", "settled", "failed", "refunded", "expired"],
    endpoints: {
      tokens: {
        method: "GET",
        path: "/api/v1/swap/tokens",
        rateLimit: tokensEp.rateLimit,
        description: tokensEp.description,
        parameters: tokensEp.parameters,
        responseFields: tokensEp.responseFields,
        sampleResponse: tokensEp.response,
      },
      quote: {
        method: "GET | POST",
        path: "/api/v1/swap/quote",
        rateLimit: quoteEp.rateLimit,
        description: quoteEp.description,
        parameters: quoteEp.parameters,
        responseFields: quoteEp.responseFields,
        sampleResponse: quoteEp.response,
        errorResponse: quoteEp.errorResponse,
      },
      create: {
        method: "POST",
        path: "/api/v1/swap/create",
        rateLimit: createEp.rateLimit,
        description: createEp.description,
        parameters: createEp.parameters,
        sampleRequestBody: createEp.body,
        responseFields: createEp.responseFields,
        sampleResponse: createEp.response,
        errorResponse: createEp.errorResponse,
      },
      status: {
        method: "GET",
        path: "/api/v1/swap/status?depositAddress=...",
        rateLimit: statusEp.rateLimit,
        description: statusEp.description,
        parameters: statusEp.parameters,
        responseFields: statusEp.responseFields,
        sampleResponse: statusEp.response,
        errorResponse: statusEp.errorResponse,
      },
    },
    feeSettlement: {
      mechanism: "TREASURY_SWEEP_WITH_USD_PARTNER_CREDIT",
      note: "100% of fees are swept to ZkPay Treasury on-chain. Upon swap settlement, 50% of the fee is converted to USD at the live CoinGecko rate and credited to the Partner Portal balance.",
      partnerGuidance:
        "Authenticate with your X-API-Key header. Settled fees accrue in USD and can be withdrawn ($1.00 minimum) in LTC, SOL, USDT (Polygon), or USDC (Base) from the Partner Portal.",
      defaultFeeBps: 200,
      minFeeBps: 170,
      maxFeeBps: 450,
      feeSplitModel: "50/50 between ZkPay Treasury and Partner",
    },
    documentation: "https://zkpay.top/docs",
    plainTextSpecUrl: "https://zkpay.top/api/v1/swap?format=text",
    unitsNotice:
      "All 'amount' parameters must be provided in atomic integer units (e.g. 1000000000 for 1 SOL, 1000000 for 1 USDC).",
  });
}

export async function OPTIONS() {
  return corsOptions();
}
