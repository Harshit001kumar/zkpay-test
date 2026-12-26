"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { motion, AnimatePresence, useReducedMotion } from "framer-motion";
import {
  Activity,
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Globe2,
  List,
  Radio,
  RotateCw,
  Zap,
} from "lucide-react";
import { chainVisual } from "@/lib/chainVisuals";
import KineticFlowCanvas from "./KineticFlowCanvas";
import LiveInspectorDrawer from "./LiveInspectorDrawer";
import {
  type LiveTelemetryWindow,
  type NetworkTelemetryPayload,
  type SelectedEntity,
  formatRelativeTime,
  formatUsdCompact,
} from "./types";

type ObservatoryView = "map" | "tape" | "corridors";

const WINDOW_OPTIONS: { id: LiveTelemetryWindow; label: string }[] = [
  { id: "24h", label: "24H" },
  { id: "7d", label: "7D" },
  { id: "all", label: "ALL" },
];

const REFRESH_INTERVAL_MS = 30_000;

export default function LiveObservatoryClient() {
  const reduce = useReducedMotion();
  const [windowKey, setWindowKey] = useState<LiveTelemetryWindow>("24h");
  const [view, setView] = useState<ObservatoryView>("map");
  const [data, setData] = useState<NetworkTelemetryPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<SelectedEntity>(null);
  const [pulseTrigger, setPulseTrigger] = useState(0);
  const [tapeFilter, setTapeFilter] = useState<string>("all");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadTelemetry = useCallback(async (w: LiveTelemetryWindow, silent = false) => {
    if (!silent) setLoading(true);
    try {
      const res = await fetch(`/api/v1/network/live?window=${encodeURIComponent(w)}`, {
        cache: "no-store",
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as NetworkTelemetryPayload;
      setData(json);
      setErrorMsg(null);
    } catch {
      setErrorMsg("Live feed reconnecting");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadTelemetry(windowKey, false);
    const id = setInterval(() => loadTelemetry(windowKey, true), REFRESH_INTERVAL_MS);
    return () => clearInterval(id);
  }, [windowKey, loadTelemetry]);

  const filteredTape = useMemo(() => {
    const swaps = data?.recentSwaps || [];
    if (tapeFilter === "all") return swaps;
    if (tapeFilter === "instant") return swaps.filter((s) => s.mode === "INSTANT");
    return swaps.filter((s) => s.fromChain === tapeFilter || s.toChain === tapeFilter);
  }, [data, tapeFilter]);

  const handleReplayPulse = () => {
    setView("map");
    setSelected(null);
    setPulseTrigger((n) => n + 1);
  };

  return (
    <main className="relative min-h-[100dvh] w-full bg-[#0e0e0f] text-[#e5e2e3] overflow-x-clip flex flex-col">
      {/* ─── Minimal floating top hairline HUD (no sidebar, no KPI card row) ─── */}
      <header className="relative z-30 w-full px-4 sm:px-7 pt-4 sm:pt-5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <Link
            href="/"
            aria-label="Back to ZkPay home"
            className="h-9 px-3 rounded-full bg-white/[0.04] hover:bg-white/[0.08] border border-white/10 inline-flex items-center gap-1.5 text-xs font-medium text-[#c6c6cd] transition"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">ZkPay</span>
          </Link>

          <div className="flex items-center gap-2">
            <span className="relative flex h-2 w-2">
              <span
                className={`absolute inline-flex h-full w-full rounded-full bg-[#34d399] opacity-75 ${
                  reduce ? "" : "animate-ping"
                }`}
              />
              <span className="relative inline-flex rounded-full h-2 w-2 bg-[#34d399]" />
            </span>
            <span className="font-mono text-xs uppercase tracking-[0.18em] text-[#e5e2e3]">
              LIVE
            </span>
          </div>

          {errorMsg && (
            <span className="text-[11px] font-mono text-amber-400">
              {errorMsg}
            </span>
          )}
        </div>

        {/* Inline whisper metrics strip (desktop) */}
        {data && (
          <div className="hidden lg:flex items-center gap-6 text-xs font-mono tabular-nums text-[#909097]">
            <div>
              <span className="uppercase tracking-[0.14em] mr-2">Vol</span>
              <span className="text-[#e5e2e3] font-medium">
                {formatUsdCompact(data.summary.totalVolumeUsd)}
              </span>
            </div>
            <div className="w-px h-3 bg-white/10" />
            <div>
              <span className="uppercase tracking-[0.14em] mr-2">Settled</span>
              <span className="text-[#e5e2e3] font-medium">
                {data.summary.settledCount}
              </span>
            </div>
            <div className="w-px h-3 bg-white/10" />
            <div>
              <span className="uppercase tracking-[0.14em] mr-2">Pool</span>
              <span className="text-[#34d399] font-medium">
                {formatUsdCompact(data.summary.poolLiquidityUsd)}
              </span>
            </div>
            <div className="w-px h-3 bg-white/10" />
            <div>
              <span className="uppercase tracking-[0.14em] mr-2">Instant</span>
              <span className="text-[#c0c6de] font-medium">
                {data.summary.instantPoolSharePct}%
              </span>
            </div>
          </div>
        )}

        {/* Window segmented toggle */}
        <div className="flex items-center gap-2">
          <div
            role="tablist"
            aria-label="Time window"
            className="p-1 rounded-full bg-[#131315] border border-white/10 inline-flex items-center"
          >
            {WINDOW_OPTIONS.map((opt) => {
              const active = windowKey === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setWindowKey(opt.id)}
                  className={`h-7 px-3 rounded-full text-[11px] font-mono tracking-[0.1em] transition ${
                    active
                      ? "bg-[#c0c6de] text-[#0e0e0f] font-semibold"
                      : "text-[#909097] hover:text-[#e5e2e3]"
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>
      </header>

      {/* Compact single-line metrics bar on mobile/tablet */}
      {data && (
        <div className="lg:hidden relative z-20 px-4 pt-3 flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums text-[#909097] border-b border-white/[0.06] pb-2.5">
          <span>
            VOL <strong className="text-[#e5e2e3] font-medium">{formatUsdCompact(data.summary.totalVolumeUsd)}</strong>
          </span>
          <span>
            TX <strong className="text-[#e5e2e3] font-medium">{data.summary.settledCount}</strong>
          </span>
          <span>
            POOL <strong className="text-[#34d399] font-medium">{formatUsdCompact(data.summary.poolLiquidityUsd)}</strong>
          </span>
          <span>
            INSTANT <strong className="text-[#c0c6de] font-medium">{data.summary.instantPoolSharePct}%</strong>
          </span>
        </div>
      )}

      {/* ─── Primary Spatial Stage ─── */}
      <section className="relative flex-1 w-full flex flex-col justify-center pb-28">
        <AnimatePresence mode="wait">
          {view === "map" && (
            <motion.div
              key="view-map"
              initial={reduce ? false : { opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={reduce ? undefined : { opacity: 0 }}
              transition={{ duration: 0.25 }}
              className="flex-1 w-full min-h-[540px] sm:min-h-[600px] flex items-center justify-center px-2 sm:px-6"
            >
              <KineticFlowCanvas
                chains={data?.chains || []}
                corridors={data?.corridors || []}
                selected={selected}
                onSelect={setSelected}
                pulseTrigger={pulseTrigger}
                loading={loading}
              />
            </motion.div>
          )}

          {view === "tape" && (
            <motion.div
              key="view-tape"
              initial={reduce ? false : { opacity: 0, y: 12 }}
              animate={{ opacity: 1, y: 0 }}
              exit={reduce ? undefined : { opacity: 0, y: -8 }}
              transition={{ duration: 0.25 }}
              className="w-full max-w-4xl mx-auto px-4 sm:px-6 pt-6 space-y-5"
            >
              <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
                <div>
                  <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight text-[#e5e2e3]">
                    Settlement Tape
                  </h1>
                  <p className="text-sm text-[#909097] mt-1">
                    Anonymized real-time settlement stream with public on-chain proofs.
                  </p>
                </div>

                {/* Minimal filter chips */}
                <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
                  {["all", "instant", "base", "sol", "polygon", "ltc"].map((f) => {
                    const active = tapeFilter === f;
                    return (
                      <button
                        key={f}
                        type="button"
                        onClick={() => setTapeFilter(f)}
                        className={`h-8 px-3 rounded-full text-[11px] font-mono uppercase tracking-[0.1em] whitespace-nowrap border transition ${
                          active
                            ? "bg-[#e5e2e3] text-[#0e0e0f] border-[#e5e2e3] font-semibold"
                            : "bg-transparent text-[#909097] border-white/10 hover:text-[#e5e2e3]"
                        }`}
                      >
                        {f}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="p-1.5 rounded-[24px] bg-white/[0.03] border border-white/10">
                <div className="rounded-[18px] bg-[#0e0e0f] shadow-[inset_0_1px_1px_rgba(255,255,255,0.08)] divide-y divide-white/[0.06]">
                  {filteredTape.length === 0 ? (
                    <div className="py-12 px-6 text-center text-sm text-[#909097]">
                      No settled swaps match this filter in the {windowKey.toUpperCase()} window.
                    </div>
                  ) : (
                    filteredTape.map((swap) => (
                      <div
                        key={swap.id}
                        onClick={() =>
                          setSelected({
                            type: "corridor",
                            id: `${swap.fromChain}->${swap.toChain}`,
                          })
                        }
                        className="px-4 sm:px-5 py-3.5 flex items-center justify-between gap-3 hover:bg-white/[0.025] transition cursor-pointer"
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <span
                            className={`w-7 h-7 rounded-full flex items-center justify-center shrink-0 ${
                              swap.mode === "INSTANT"
                                ? "bg-[#34d399]/10 text-[#34d399]"
                                : "bg-[#c0c6de]/10 text-[#c0c6de]"
                            }`}
                          >
                            {swap.mode === "INSTANT" ? (
                              <Zap className="w-3.5 h-3.5" />
                            ) : (
                              <Globe2 className="w-3.5 h-3.5" />
                            )}
                          </span>
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 text-sm font-medium text-[#e5e2e3] truncate">
                              <span>{swap.fromAsset}</span>
                              <ArrowRight className="w-3.5 h-3.5 text-[#909097] shrink-0" />
                              <span>{swap.toAsset}</span>
                            </div>
                            <div className="text-[11px] font-mono text-[#909097] tabular-nums mt-0.5">
                              {chainVisual(swap.fromChain).code} → {chainVisual(swap.toChain).code} · {swap.amountInFormatted} {swap.fromAsset} · {formatRelativeTime(swap.settledAt)}
                            </div>
                          </div>
                        </div>

                        <div className="flex items-center gap-3 shrink-0">
                          <div className="text-right">
                            <div className="text-sm font-mono tabular-nums text-[#e5e2e3]">
                              {formatUsdCompact(swap.amountUsd)}
                            </div>
                            <div
                              className={`text-[10px] font-mono uppercase tracking-[0.12em] ${
                                swap.mode === "INSTANT" ? "text-[#34d399]" : "text-[#909097]"
                              }`}
                            >
                              {swap.mode === "INSTANT" ? "Instant" : "Cross-Chain"}
                            </div>
                          </div>
                          {swap.explorerUrl && (
                            <a
                              href={swap.explorerUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              onClick={(e) => e.stopPropagation()}
                              aria-label="Open on-chain proof"
                              className="w-7 h-7 rounded-full bg-white/[0.05] hover:bg-white/10 flex items-center justify-center text-[#c0c6de] transition"
                            >
                              <ArrowUpRight className="w-3.5 h-3.5" />
                            </a>
                          )}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </motion.div>
          )}

          {view === "corridors" && (
            <motion.div
              key="view-corridors"
              initial={reduce ? false : { opacity: 0, y: 12 }}
              animate={{ opacity: 1, y: 0 }}
              exit={reduce ? undefined : { opacity: 0, y: -8 }}
              transition={{ duration: 0.25 }}
              className="w-full max-w-4xl mx-auto px-4 sm:px-6 pt-6 space-y-5"
            >
              <div>
                <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight text-[#e5e2e3]">
                  Active Corridors
                </h1>
                <p className="text-sm text-[#909097] mt-1">
                  Directional cross-chain volume ranked for the {windowKey.toUpperCase()} window.
                </p>
              </div>

              <div className="p-1.5 rounded-[24px] bg-white/[0.03] border border-white/10">
                <div className="rounded-[18px] bg-[#0e0e0f] shadow-[inset_0_1px_1px_rgba(255,255,255,0.08)] divide-y divide-white/[0.06]">
                  {(data?.corridors || []).length === 0 ? (
                    <div className="py-12 px-6 text-center text-sm text-[#909097]">
                      No corridors settled yet in this window.
                    </div>
                  ) : (
                    (data?.corridors || []).map((c, idx) => {
                      const fromV = chainVisual(c.fromChain);
                      const toV = chainVisual(c.toChain);
                      const hasInstant = c.instantCount > 0;
                      return (
                        <button
                          key={c.id}
                          type="button"
                          onClick={() => setSelected({ type: "corridor", id: c.id })}
                          className="w-full px-4 sm:px-5 py-4 text-left hover:bg-white/[0.025] transition space-y-2"
                        >
                          <div className="flex items-center justify-between gap-3">
                            <div className="flex items-center gap-3 min-w-0">
                              <span className="text-xs font-mono text-[#606068] tabular-nums w-5">
                                {String(idx + 1).padStart(2, "0")}
                              </span>
                              <div className="flex items-center gap-2 text-sm sm:text-base font-medium text-[#e5e2e3]">
                                <span
                                  className="w-2 h-2 rounded-full"
                                  style={{ backgroundColor: fromV.color }}
                                />
                                <span>{fromV.code}</span>
                                <ArrowRight className="w-3.5 h-3.5 text-[#909097]" />
                                <span
                                  className="w-2 h-2 rounded-full"
                                  style={{ backgroundColor: toV.color }}
                                />
                                <span>{toV.code}</span>
                              </div>
                              <span className="hidden sm:inline text-xs font-mono text-[#909097]">
                                {c.topPair}
                              </span>
                              {hasInstant && (
                                <span className="inline-flex items-center gap-1 text-[10px] font-mono uppercase tracking-[0.1em] text-[#34d399]">
                                  <Zap className="w-3 h-3" />
                                  Instant
                                </span>
                              )}
                            </div>

                            <div className="flex items-center gap-4 shrink-0 font-mono tabular-nums">
                              <span className="hidden sm:inline text-xs text-[#909097]">
                                {c.count} tx
                              </span>
                              <span className="text-sm text-[#e5e2e3]">
                                {formatUsdCompact(c.volumeUsd)}
                              </span>
                            </div>
                          </div>

                          <div className="h-1 w-full rounded-full bg-white/[0.05] overflow-hidden">
                            <div
                              className={`h-full rounded-full transition-all duration-500 ${
                                hasInstant ? "bg-[#34d399]" : "bg-[#c0c6de]/80"
                              }`}
                              style={{ width: `${Math.max(4, Math.min(100, c.sharePct))}%` }}
                            />
                          </div>
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </section>

      {/* ─── Contextual Slide-Over / Mobile Bottom Sheet ─── */}
      <LiveInspectorDrawer
        selected={selected}
        data={data}
        onClose={() => setSelected(null)}
        onSelect={setSelected}
      />

      {/* ─── Floating 1-Thumb Bottom Command Dock ─── */}
      <div className="fixed bottom-4 sm:bottom-6 inset-x-0 z-30 flex justify-center px-4 pb-[env(safe-area-inset-bottom)] pointer-events-none">
        <nav
          aria-label="Observatory mode"
          className="pointer-events-auto p-1.5 rounded-full bg-[#131315]/90 backdrop-blur-2xl border border-white/12 shadow-[0_12px_40px_rgba(0,0,0,0.6)] inline-flex items-center gap-1"
        >
          <button
            type="button"
            onClick={() => setView("map")}
            className={`h-10 px-3.5 sm:px-4 rounded-full inline-flex items-center gap-2 text-xs font-medium transition ${
              view === "map"
                ? "bg-[#e5e2e3] text-[#0e0e0f]"
                : "text-[#c6c6cd] hover:bg-white/[0.06]"
            }`}
          >
            <Radio className="w-3.5 h-3.5" />
            <span>Flow</span>
          </button>

          <button
            type="button"
            onClick={() => setView("tape")}
            className={`h-10 px-3.5 sm:px-4 rounded-full inline-flex items-center gap-2 text-xs font-medium transition ${
              view === "tape"
                ? "bg-[#e5e2e3] text-[#0e0e0f]"
                : "text-[#c6c6cd] hover:bg-white/[0.06]"
            }`}
          >
            <List className="w-3.5 h-3.5" />
            <span>Tape</span>
          </button>

          <button
            type="button"
            onClick={() => setView("corridors")}
            className={`h-10 px-3.5 sm:px-4 rounded-full inline-flex items-center gap-2 text-xs font-medium transition ${
              view === "corridors"
                ? "bg-[#e5e2e3] text-[#0e0e0f]"
                : "text-[#c6c6cd] hover:bg-white/[0.06]"
            }`}
          >
            <Activity className="w-3.5 h-3.5" />
            <span>Corridors</span>
          </button>

          <div className="w-px h-5 bg-white/10 mx-0.5" />

          <button
            type="button"
            onClick={handleReplayPulse}
            title="Replay flow pulse"
            aria-label="Replay flow pulse"
            className="h-10 px-3 sm:px-3.5 rounded-full inline-flex items-center gap-1.5 text-xs font-medium text-[#34d399] hover:bg-[#34d399]/10 active:scale-[0.97] transition"
          >
            <RotateCw className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Pulse</span>
          </button>
        </nav>
      </div>
    </main>
  );
}
