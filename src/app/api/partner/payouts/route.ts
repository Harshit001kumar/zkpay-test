import { NextResponse } from "next/server";
import { verifyUserRequest } from "@/lib/server/userAuth";
import {
  requestPartnerPayout,
  listPartnerPayoutRequests,
  SUPPORTED_PAYOUT_OPTIONS,
  MIN_PAYOUT_AMOUNT_USD,
} from "@/lib/server/partnerBalanceStore";
import { tryAutoExecutePartnerPayout } from "@/lib/server/partnerAutoPayout";
import { enforceRateLimit } from "@/lib/server/rateLimit";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const { response: rlResp } = enforceRateLimit(req, "partner_read", undefined, { cors: false });
  if (rlResp) return rlResp;

  const auth = await verifyUserRequest(req);
  if (!auth.authorized || !auth.userId) {
    return NextResponse.json({ error: auth.error || "Unauthorized" }, { status: auth.status });
  }

  try {
    const payouts = await listPartnerPayoutRequests(auth.userId);
    return NextResponse.json({
      success: true,
      payouts,
      supportedOptions: SUPPORTED_PAYOUT_OPTIONS,
      minPayoutUsd: MIN_PAYOUT_AMOUNT_USD,
    });
  } catch (err: any) {
    console.error("[PartnerPayouts] GET Error:", err);
    return NextResponse.json(
      { success: false, error: err.message || "Failed to load payouts" },
      { status: 500 }
    );
  }
}

export async function POST(req: Request) {
  const { response: rlResp } = enforceRateLimit(req, "partner_write", undefined, { cors: false });
  if (rlResp) return rlResp;

  const auth = await verifyUserRequest(req);
  if (!auth.authorized || !auth.userId) {
    return NextResponse.json({ error: auth.error || "Unauthorized" }, { status: auth.status });
  }

  try {
    const body = await req.json().catch(() => ({}));
    const { payoutOption, destinationAddress } = body;

    if (!payoutOption || !destinationAddress) {
      return NextResponse.json(
        { success: false, error: "Missing required fields: payoutOption, destinationAddress" },
        { status: 400 }
      );
    }

    // Full-balance withdrawal only — ignores any client-supplied partial amount
    const ticket = await requestPartnerPayout({
      userId: auth.userId,
      partnerWalletAddress: auth.walletAddress,
      payoutOption,
      destinationAddress: String(destinationAddress).trim(),
    });

    let finalTicket = ticket;
    let autoProcessed = false;
    let mode: "DIRECT" | "CROSS_ASSET_SWAP" | "MANUAL" = "MANUAL";
    let message = "Withdrawal request submitted for manual review.";

    try {
      const autoRes = await tryAutoExecutePartnerPayout(ticket);
      finalTicket = autoRes.ticket;
      autoProcessed = autoRes.processed;
      mode = autoRes.mode;
      message = autoRes.message;
    } catch (autoErr: any) {
      console.warn("[PartnerPayouts] Auto-payout non-fatal fallback:", autoErr?.message || autoErr);
    }

    return NextResponse.json({
      success: true,
      ticket: finalTicket,
      autoProcessed,
      mode,
      message,
    });
  } catch (err: any) {
    console.error("[PartnerPayouts] POST Error:", err);
    return NextResponse.json(
      { success: false, error: err.message || "Failed to request payout" },
      { status: 400 }
    );
  }
}
