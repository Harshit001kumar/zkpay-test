import { corsJson, corsOptions } from "@/lib/server/cors";
import { enforceRateLimit } from "@/lib/server/rateLimit";
import { getSwapQuote, SwapQuoteParams } from "@/lib/server/swapRouter";
import { resolvePublicApiAuth } from "@/lib/server/publicApiAuth";

export const dynamic = "force-dynamic";

/**
 * Parses parameters from either query string or JSON body.
 */
async function extractQuoteParams(req: Request): Promise<SwapQuoteParams> {
  if (req.method === "POST") {
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      const err: any = new Error("Request body must be a JSON object.");
      err.code = "INVALID_BODY";
      err.statusCode = 400;
      throw err;
    }
    const resolvedOriginChain = body.originChain || body.fromChain || body.chain || body.origin_chain || body.srcChain || undefined;
    const resolvedDestChain = body.destinationChain || body.toChain || body.destChain || body.targetChain || body.destination_chain || body.to_chain || body.dstChain || undefined;

    const sourceAsset = (body.originAsset && typeof body.originAsset === "string" && (body.originAsset.startsWith("zkp:") || body.originAsset.startsWith("nep")))
      ? body.originAsset
      : (body.fromAsset || body.originAsset);
    const targetAsset = (body.destinationAsset && typeof body.destinationAsset === "string" && (body.destinationAsset.startsWith("zkp:") || body.destinationAsset.startsWith("nep")))
      ? body.destinationAsset
      : (body.toAsset || body.destinationAsset);
    const feeRecipient = body.feeRecipient || body.partnerAddress || body.partnerFeeRecipient;
    const recipientAddress = body.recipient || body.recipientAddress;

    const optStrings = [
      targetAsset,
      resolvedOriginChain,
      resolvedDestChain,
      feeRecipient,
      recipientAddress,
      body.refundTo,
    ];
    if (
      typeof sourceAsset !== "string" ||
      optStrings.some((v) => v !== undefined && v !== null && typeof v !== "string") ||
      (body.amount !== undefined && typeof body.amount !== "string" && typeof body.amount !== "number")
    ) {
      const err: any = new Error("Invalid parameter type: asset, chain, and address fields must be strings.");
      err.code = "INVALID_INPUT_TYPE";
      err.statusCode = 400;
      throw err;
    }

    return {
      fromAsset: sourceAsset,
      toAsset: targetAsset,
      chain: resolvedOriginChain,
      originChain: resolvedOriginChain,
      destinationChain: resolvedDestChain,
      amount: body.amount !== undefined && body.amount !== null ? String(body.amount) : "",
      feeRecipient,
      totalFeeBps: typeof body.totalFeeBps === "number" ? body.totalFeeBps : (body.feeBps ? Number(body.feeBps) : undefined),
      slippageBps: typeof body.slippageBps === "number" ? body.slippageBps : undefined,
      recipientAddress,
      refundTo: body.refundTo,
      swapType: "FLEX_INPUT",
    };
  }

  const { searchParams } = new URL(req.url);
  const resolvedOriginChain =
    searchParams.get("originChain") ||
    searchParams.get("fromChain") ||
    searchParams.get("chain") ||
    searchParams.get("origin_chain") ||
    searchParams.get("srcChain") ||
    undefined;

  const resolvedDestChain =
    searchParams.get("destinationChain") ||
    searchParams.get("toChain") ||
    searchParams.get("destChain") ||
    searchParams.get("targetChain") ||
    searchParams.get("destination_chain") ||
    searchParams.get("to_chain") ||
    searchParams.get("dstChain") ||
    undefined;

  const qOrigin = searchParams.get("originAsset") || "";
  const qFrom = searchParams.get("fromAsset") || "";
  const sourceAsset = (qOrigin && (qOrigin.startsWith("zkp:") || qOrigin.startsWith("nep"))) ? qOrigin : (qFrom || qOrigin);

  const qDest = searchParams.get("destinationAsset") || "";
  const qTo = searchParams.get("toAsset") || "";
  const targetAsset = (qDest && (qDest.startsWith("zkp:") || qDest.startsWith("nep"))) ? qDest : (qTo || qDest || undefined);

  return {
    fromAsset: sourceAsset,
    toAsset: targetAsset,
    chain: resolvedOriginChain,
    originChain: resolvedOriginChain,
    destinationChain: resolvedDestChain,
    amount: searchParams.get("amount") || "",
    feeRecipient: searchParams.get("feeRecipient") || searchParams.get("partnerAddress") || searchParams.get("partnerFeeRecipient") || undefined,
    totalFeeBps: searchParams.get("totalFeeBps") ? Number(searchParams.get("totalFeeBps")) : (searchParams.get("feeBps") ? Number(searchParams.get("feeBps")) : undefined),
    slippageBps: searchParams.get("slippageBps") ? Number(searchParams.get("slippageBps")) : undefined,
    recipientAddress: searchParams.get("recipient") || searchParams.get("recipientAddress") || undefined,
    refundTo: searchParams.get("refundTo") || undefined,
    swapType: "FLEX_INPUT",
  };
}

async function handleQuote(req: Request) {
  const auth = await resolvePublicApiAuth(req);
  const validatedKeyId = auth.ok
    ? (auth.apiKeyRecord?.id || (auth.isEnvKey ? "admin_env" : auth.userId || "auth_user"))
    : undefined;

  const { response: rateLimitResp, rateLimit } = enforceRateLimit(req, "quote", validatedKeyId);
  if (rateLimitResp) return rateLimitResp;

  try {
    const params = await extractQuoteParams(req);

    if (!params.fromAsset || !params.amount || params.amount === "0") {
      return corsJson(
        {
          success: false,
          error: "MISSING_REQUIRED_FIELDS",
          message: "Missing required fields: 'fromAsset' and 'amount' (in atomic units).",
        },
        { status: 400, headers: rateLimit.headers }
      );
    }

    const isPartnerApi = Boolean(auth.apiKeyRecord);
    const apiKeyId = auth.apiKeyRecord?.id || undefined;
    const partnerUserId = auth.apiKeyRecord?.userId || undefined;

    const quote = await getSwapQuote({
      ...params,
      feeRecipient: isPartnerApi
        ? (params.feeRecipient || auth.apiKeyRecord?.walletAddress || undefined)
        : undefined,
      totalFeeBps: isPartnerApi || auth.isEnvKey ? params.totalFeeBps : undefined,
      apiKeyId,
      partnerUserId,
    });

    return corsJson(
      {
        success: true,
        quote,
      },
      { headers: rateLimit.headers }
    );
  } catch (err: any) {
    console.error("[SwapQuote] Error:", err.message || err);
    const isClientError =
      err.code === "AMOUNT_BELOW_MINIMUM" ||
      err.code === "INVALID_AMOUNT" ||
      err.code === "INVALID_RECIPIENT" ||
      err.code === "INVALID_REFUND_ADDRESS" ||
      err.code === "INVALID_FEE_RECIPIENT" ||
      err.code === "NO_SOLVER_LIQUIDITY" ||
      err.code === "PAIR_UNAVAILABLE" ||
      err.code === "SOLVER_REJECTED";
    const statusCode = err.statusCode || (isClientError ? 400 : 503);
    const body: Record<string, any> = {
      success: false,
      error: err.code || "SOLVER_NETWORK_BUSY",
      message: err.message || "Failed to generate swap quote",
    };
    if (err.minAmountRequired) {
      body.minAmountRequired = err.minAmountRequired;
    }
    return corsJson(body, { status: statusCode, headers: rateLimit.headers });
  }
}

export async function GET(req: Request) {
  return handleQuote(req);
}

export async function POST(req: Request) {
  return handleQuote(req);
}

export async function OPTIONS() {
  return corsOptions();
}
