import { corsOptions } from "@/lib/server/cors";
import { handleHealthRequest } from "@/app/api/health/route";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(req: Request) {
  return handleHealthRequest(req, {
    service: "ZkPay API",
    version: "1.0.0",
    network: "Base Mainnet",
    chainId: 8453,
  });
}

export async function OPTIONS() {
  return corsOptions();
}
