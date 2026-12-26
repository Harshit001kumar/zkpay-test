import { NextResponse } from "next/server";
import {
  getLiveNetworkTelemetry,
  normalizeTelemetryWindow,
} from "@/lib/server/networkTelemetry";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const windowParam = normalizeTelemetryWindow(searchParams.get("window"));
    const payload = await getLiveNetworkTelemetry(windowParam);

    return NextResponse.json(payload, {
      status: 200,
      headers: {
        "Cache-Control": "public, s-maxage=20, stale-while-revalidate=40",
      },
    });
  } catch (err) {
    console.error("[API /v1/network/live] Error:", err);
    return NextResponse.json(
      { error: "Unable to load live network telemetry." },
      { status: 500 }
    );
  }
}
