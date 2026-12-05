import { NextResponse } from "next/server";
import { verifyAdminRequest, recordAdminAudit } from "@/lib/server/adminAuth";
import { enforceRateLimit, getClientIp } from "@/lib/server/rateLimit";
import { runProfitAudit } from "@/lib/server/profitAudit";
import { sweepAllProxyDustToRelayer } from "@/lib/server/proxyForwarder";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(req: Request) {
  const { response: rlResp, rateLimit } = enforceRateLimit(req, "default");
  if (rlResp) return rlResp;

  const auth = await verifyAdminRequest(req);
  if (!auth.authorized) {
    return NextResponse.json(
      { success: false, error: auth.error || "Unauthorized" },
      { status: auth.status, headers: rateLimit.headers }
    );
  }

  try {
    const { searchParams } = new URL(req.url);
    const rawDays = searchParams.get("days");
    const days = rawDays && rawDays !== "all" ? parseInt(rawDays, 10) : undefined;
    const limit = parseInt(searchParams.get("limit") || "1000", 10);

    const audit = await runProfitAudit({
      days: days && Number.isFinite(days) && days > 0 ? days : undefined,
      limit: Number.isFinite(limit) ? limit : 1000,
    });

    return NextResponse.json(
      { success: true, audit },
      { headers: rateLimit.headers }
    );
  } catch (err: any) {
    console.error("[AdminAudit] GET error:", err);
    return NextResponse.json(
      { success: false, error: err?.message || "Failed running profit audit" },
      { status: 500, headers: rateLimit.headers }
    );
  }
}

export async function POST(req: Request) {
  const { response: rlResp, rateLimit } = enforceRateLimit(req, "create");
  if (rlResp) return rlResp;

  const auth = await verifyAdminRequest(req);
  if (!auth.authorized) {
    return NextResponse.json(
      { success: false, error: auth.error || "Unauthorized" },
      { status: auth.status, headers: rateLimit.headers }
    );
  }

  try {
    const body = await req.json().catch(() => ({}));
    if (body?.action === "recycle_dust") {
      const chain = ["polygon", "base", "bsc"].includes(String(body.chain || "").toLowerCase())
        ? String(body.chain).toLowerCase()
        : "polygon";
      const res = await sweepAllProxyDustToRelayer(chain, 100);
      await recordAdminAudit({
        adminUserId: auth.userId,
        adminWallet: auth.walletAddress,
        clientIp: getClientIp(req),
        action: "RECYCLE_PROXY_GAS_DUST",
        target: chain,
        amount: `${res.totalSweptFormatted} (${res.sweptCount} wallets)`,
        status: "SUCCESS",
      }).catch(() => {});
      return NextResponse.json(
        { success: true, result: res },
        { headers: rateLimit.headers }
      );
    }

    return NextResponse.json(
      { success: false, error: "Unsupported audit action." },
      { status: 400, headers: rateLimit.headers }
    );
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message || "Failed executing audit action" },
      { status: 500, headers: rateLimit.headers }
    );
  }
}
