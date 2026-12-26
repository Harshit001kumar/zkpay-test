export type LiveTelemetryWindow = "24h" | "7d" | "all";

export interface PublicChainTelemetry {
  id: string;
  inflowUsd: number;
  outflowUsd: number;
  totalVolumeUsd: number;
  swapCount: number;
  hasInstantPool: boolean;
  poolStatus: "READY" | "LOW" | "PAUSED" | "CROSS_CHAIN";
  poolUsd: number;
}

export interface PublicCorridorTelemetry {
  id: string;
  fromChain: string;
  toChain: string;
  volumeUsd: number;
  count: number;
  instantCount: number;
  topPair: string;
  sharePct: number;
}

export interface PublicRecentSwap {
  id: string;
  fromChain: string;
  toChain: string;
  fromAsset: string;
  toAsset: string;
  amountInFormatted: string;
  amountUsd: number;
  mode: "INSTANT" | "CROSS_CHAIN";
  settledAt: number;
  explorerUrl: string | null;
}

export interface NetworkTelemetryPayload {
  window: LiveTelemetryWindow;
  generatedAt: number;
  summary: {
    totalVolumeUsd: number;
    settledCount: number;
    instantPoolSharePct: number;
    activeCorridors: number;
    activeChains: number;
    poolLiquidityUsd: number;
  };
  chains: PublicChainTelemetry[];
  corridors: PublicCorridorTelemetry[];
  recentSwaps: PublicRecentSwap[];
}

export type SelectedEntity =
  | { type: "chain"; id: string }
  | { type: "corridor"; id: string }
  | null;

export function formatUsdCompact(val: number): string {
  if (!Number.isFinite(val) || val <= 0) return "$0.00";
  if (val >= 1_000_000) return `$${(val / 1_000_000).toFixed(2)}M`;
  if (val >= 10_000) return `$${(val / 1_000).toFixed(1)}K`;
  if (val >= 1_000) return `$${val.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
  return `$${val.toFixed(2)}`;
}

export function formatRelativeTime(ts: number, nowMs = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d ago`;
}
