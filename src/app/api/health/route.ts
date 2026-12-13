import crypto from "crypto";
import { NextResponse } from "next/server";
import { ensureProxySweeperDaemonRunning, runProxySweeperTick } from "@/lib/server/proxyForwarder";
import { enforceRateLimit } from "@/lib/server/rateLimit";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

let lastHealthSweepAt = 0;
const HEALTH_SWEEP_MIN_INTERVAL_MS = 20_000;

function timingSafeSecretMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export async function handleHealthRequest(
  req: Request,
  extraFields?: Record<string, unknown>
) {
  let tickResult: { checked: number; processed: number } | undefined;
  let sweepSkipped = false;
  let sweepAuthorized = false;

  try {
    ensureProxySweeperDaemonRunning();
    const { searchParams } = new URL(req.url);
    if (searchParams.get("sweep") === "1" || searchParams.get("sweep") === "true") {
      const cronSecret = process.env.CRON_SECRET?.trim();
      if (cronSecret) {
        const authHeader = req.headers.get("authorization") || "";
        const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
        const querySecret =
          searchParams.get("secret")?.trim() ||
          searchParams.get("cron_secret")?.trim() ||
          "";
        const provided =
          bearer || req.headers.get("x-cron-secret")?.trim() || querySecret;
        if (!provided || !timingSafeSecretMatch(provided, cronSecret)) {
          console.warn(
            "[HealthSweep] Rejected ?sweep=1: CRON_SECRET is set in env, but request lacked matching Authorization Bearer, x-cron-secret header, or ?secret= param."
          );
          return NextResponse.json(
            { error: "Unauthorized sweep trigger" },
            { status: 401, headers: { "Cache-Control": "no-store, max-age=0" } }
          );
        }
      } else {
        // No CRON_SECRET configured: allow debounced cron sweeps protected by IP rate limit
        const { response: rateLimitResp } = enforceRateLimit(req, "tokens", undefined, {
          cors: false,
        });
        if (rateLimitResp) return rateLimitResp;
      }
      sweepAuthorized = true;

      const now = Date.now();
      if (now - lastHealthSweepAt >= HEALTH_SWEEP_MIN_INTERVAL_MS) {
        lastHealthSweepAt = now;
        tickResult = await runProxySweeperTick();
      } else {
        sweepSkipped = true;
      }
    }
  } catch (err) {
    console.warn("[HealthSweep] Sweep tick warning:", err);
  }

  return NextResponse.json(
    {
      status: "ok",
      ...(extraFields || {}),
      timestamp: Date.now(),
      ...(sweepAuthorized && tickResult ? { tick: tickResult } : {}),
      ...(sweepAuthorized && sweepSkipped ? { sweepSkipped: true } : {}),
    },
    { headers: { "Cache-Control": "no-store, max-age=0" } }
  );
}

export async function GET(req: Request) {
  return handleHealthRequest(req);
}
