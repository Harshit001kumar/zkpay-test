"use client";

import React from "react";
import Link from "next/link";
import { motion, AnimatePresence, useReducedMotion } from "framer-motion";
import { X, ArrowUpRight, ArrowRight, Zap, Globe2 } from "lucide-react";
import { chainVisual } from "@/lib/chainVisuals";
import {
  type NetworkTelemetryPayload,
  type SelectedEntity,
  formatUsdCompact,
  formatRelativeTime,
} from "./types";

interface LiveInspectorDrawerProps {
  selected: SelectedEntity;
  data: NetworkTelemetryPayload | null;
  onClose: () => void;
  onSelect: (entity: SelectedEntity) => void;
}

export default function LiveInspectorDrawer({
  selected,
  data,
  onClose,
  onSelect,
}: LiveInspectorDrawerProps) {
  const reduce = useReducedMotion();

  const chain =
    selected?.type === "chain"
      ? data?.chains.find((c) => c.id === selected.id) || null
      : null;

  const parsedCorridorId =
    selected?.type === "corridor" && selected.id.includes("->")
      ? selected.id.split("->")
      : null;

  const corridor =
    selected?.type === "corridor"
      ? data?.corridors.find((c) => c.id === selected.id) ||
        (parsedCorridorId && parsedCorridorId[0] && parsedCorridorId[1]
          ? {
              id: selected.id,
              fromChain: parsedCorridorId[0],
              toChain: parsedCorridorId[1],
              volumeUsd: 0,
              count: 0,
              instantCount: 0,
              topPair: `${chainVisual(parsedCorridorId[0]).code} → ${chainVisual(parsedCorridorId[1]).code}`,
              sharePct: 0,
            }
          : null)
      : null;

  const isOpen = Boolean(selected && data && (chain || corridor));

  const relatedCorridors =
    chain && data
      ? data.corridors
          .filter((c) => c.fromChain === chain.id || c.toChain === chain.id)
          .slice(0, 5)
      : [];

  const relatedSwaps =
    data && selected
      ? data.recentSwaps
          .filter((s) =>
            selected.type === "chain"
              ? s.fromChain === selected.id || s.toChain === selected.id
              : `${s.fromChain}->${s.toChain}` === selected.id
          )
          .slice(0, 6)
      : [];

  const inflowPct =
    chain && chain.inflowUsd + chain.outflowUsd > 0
      ? Math.round((chain.inflowUsd / (chain.inflowUsd + chain.outflowUsd)) * 100)
      : 50;

  return (
    <AnimatePresence>
      {isOpen && (
        <>
          {/* Mobile backdrop */}
          <motion.div
            key="drawer-backdrop"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: reduce ? 0 : 0.2 }}
            onClick={onClose}
            className="fixed inset-0 z-40 bg-black/55 backdrop-blur-[2px] md:hidden"
          />

          {/* Slide-over right drawer (desktop) / bottom sheet (mobile) */}
          <motion.aside
            key="drawer-panel"
            initial={
              reduce
                ? { opacity: 0 }
                : { opacity: 0, x: 24, y: 24 }
            }
            animate={{ opacity: 1, x: 0, y: 0 }}
            exit={
              reduce
                ? { opacity: 0 }
                : { opacity: 0, x: 24, y: 24 }
            }
            transition={{ type: "spring", stiffness: 260, damping: 28 }}
            aria-label="Network inspector"
            className="fixed inset-x-0 bottom-0 md:inset-x-auto md:top-20 md:right-6 md:bottom-24 z-50 w-full md:w-[360px] max-h-[78dvh] md:max-h-none rounded-t-[28px] md:rounded-[28px] p-1.5 bg-white/[0.04] border border-white/10 shadow-2xl flex flex-col"
          >
            <div className="flex-1 overflow-y-auto rounded-[22px] bg-[#0e0e0f] shadow-[inset_0_1px_1px_rgba(255,255,255,0.1)] p-5 space-y-5">
              {/* Mobile drag handle */}
              <div className="md:hidden w-10 h-1 rounded-full bg-white/15 mx-auto -mt-1 mb-1" />

              {/* Header */}
              {chain && (() => {
                const v = chainVisual(chain.id);
                return (
                  <div className="flex items-start justify-between gap-3">
                    <div className="space-y-1">
                      <div className="flex items-center gap-2">
                        <span
                          className="w-2.5 h-2.5 rounded-full"
                          style={{ backgroundColor: v.color }}
                        />
                        <h3 className="text-xl font-semibold tracking-tight text-[#e5e2e3]">
                          {v.name}
                        </h3>
                        <span className="text-[11px] font-mono text-[#909097] uppercase">
                          {v.vm}
                        </span>
                      </div>
                      <p className="text-xs font-mono text-[#909097]">
                        Finality {v.finality || "live"} ·{" "}
                        {chain.hasInstantPool ? (
                          <span className="text-[#34d399]">
                            Instant Pool {chain.poolStatus}
                          </span>
                        ) : (
                          <span className="text-[#c0c6de]">Cross-Chain Rail</span>
                        )}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={onClose}
                      aria-label="Close inspector"
                      className="w-8 h-8 rounded-full bg-white/[0.05] hover:bg-white/10 flex items-center justify-center text-[#c6c6cd] transition"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                );
              })()}

              {corridor && (() => {
                const fromV = chainVisual(corridor.fromChain);
                const toV = chainVisual(corridor.toChain);
                return (
                  <div className="flex items-start justify-between gap-3">
                    <div className="space-y-1">
                      <div className="flex items-center gap-2 text-[#e5e2e3]">
                        <span className="text-xl font-semibold tracking-tight">
                          {fromV.code}
                        </span>
                        <ArrowRight className="w-4 h-4 text-[#909097]" />
                        <span className="text-xl font-semibold tracking-tight">
                          {toV.code}
                        </span>
                      </div>
                      <p className="text-xs font-mono text-[#909097]">
                        {corridor.topPair} · {corridor.sharePct}% of window flow
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={onClose}
                      aria-label="Close inspector"
                      className="w-8 h-8 rounded-full bg-white/[0.05] hover:bg-white/10 flex items-center justify-center text-[#c6c6cd] transition"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                );
              })()}

              {/* Primary metrics strip (minimalist hairline, no nested boxes) */}
              {chain && (
                <div className="space-y-4">
                  <div className="grid grid-cols-3 gap-3 border-y border-white/10 py-3.5">
                    <div>
                      <div className="text-[10px] font-mono uppercase tracking-[0.14em] text-[#909097]">
                        Volume
                      </div>
                      <div className="text-base font-mono tabular-nums font-medium text-[#e5e2e3] mt-0.5">
                        {formatUsdCompact(chain.totalVolumeUsd)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] font-mono uppercase tracking-[0.14em] text-[#909097]">
                        Swaps
                      </div>
                      <div className="text-base font-mono tabular-nums font-medium text-[#e5e2e3] mt-0.5">
                        {chain.swapCount}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] font-mono uppercase tracking-[0.14em] text-[#909097]">
                        Pool
                      </div>
                      <div className="text-base font-mono tabular-nums font-medium text-[#34d399] mt-0.5">
                        {chain.hasInstantPool ? formatUsdCompact(chain.poolUsd) : "Routed"}
                      </div>
                    </div>
                  </div>

                  {/* Inflow vs Outflow balance rail */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-[11px] font-mono tabular-nums text-[#909097]">
                      <span>IN {formatUsdCompact(chain.inflowUsd)}</span>
                      <span>OUT {formatUsdCompact(chain.outflowUsd)}</span>
                    </div>
                    <div className="h-1.5 w-full rounded-full bg-white/[0.07] overflow-hidden flex">
                      <div
                        className="h-full bg-[#34d399] transition-all duration-500"
                        style={{ width: `${inflowPct}%` }}
                      />
                      <div
                        className="h-full bg-[#c0c6de]/70 transition-all duration-500"
                        style={{ width: `${100 - inflowPct}%` }}
                      />
                    </div>
                  </div>
                </div>
              )}

              {corridor && (
                <div className="grid grid-cols-3 gap-3 border-y border-white/10 py-3.5">
                  <div>
                    <div className="text-[10px] font-mono uppercase tracking-[0.14em] text-[#909097]">
                      Volume
                    </div>
                    <div className="text-base font-mono tabular-nums font-medium text-[#e5e2e3] mt-0.5">
                      {formatUsdCompact(corridor.volumeUsd)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] font-mono uppercase tracking-[0.14em] text-[#909097]">
                      Swaps
                    </div>
                    <div className="text-base font-mono tabular-nums font-medium text-[#e5e2e3] mt-0.5">
                      {corridor.count}
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] font-mono uppercase tracking-[0.14em] text-[#909097]">
                      Instant
                    </div>
                    <div className="text-base font-mono tabular-nums font-medium text-[#34d399] mt-0.5">
                      {corridor.instantCount}
                    </div>
                  </div>
                </div>
              )}

              {/* Connected Corridors (when inspecting a chain) */}
              {chain && relatedCorridors.length > 0 && (
                <div className="space-y-2">
                  <div className="text-[10px] font-mono uppercase tracking-[0.16em] text-[#909097]">
                    Active Corridors
                  </div>
                  <div className="divide-y divide-white/[0.06]">
                    {relatedCorridors.map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() => onSelect({ type: "corridor", id: c.id })}
                        className="w-full py-2.5 flex items-center justify-between text-left hover:bg-white/[0.03] rounded-lg px-1.5 -mx-1.5 transition"
                      >
                        <div className="flex items-center gap-2 text-sm text-[#e5e2e3]">
                          <span className="font-medium">
                            {chainVisual(c.fromChain).code}
                          </span>
                          <ArrowRight className="w-3.5 h-3.5 text-[#909097]" />
                          <span className="font-medium">
                            {chainVisual(c.toChain).code}
                          </span>
                          {c.instantCount > 0 && (
                            <Zap className="w-3 h-3 text-[#34d399]" />
                          )}
                        </div>
                        <span className="text-xs font-mono tabular-nums text-[#c6c6cd]">
                          {formatUsdCompact(c.volumeUsd)}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Recent anonymized settlements */}
              <div className="space-y-2">
                <div className="text-[10px] font-mono uppercase tracking-[0.16em] text-[#909097]">
                  Recent Settlements
                </div>
                {relatedSwaps.length === 0 ? (
                  <p className="text-xs text-[#909097] py-2">
                    No settled swaps recorded for this selection in the current window.
                  </p>
                ) : (
                  <div className="divide-y divide-white/[0.06]">
                    {relatedSwaps.map((s) => (
                      <div
                        key={s.id}
                        className="py-2.5 flex items-center justify-between gap-2"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 text-xs font-medium text-[#e5e2e3]">
                            {s.mode === "INSTANT" ? (
                              <Zap className="w-3 h-3 text-[#34d399] shrink-0" />
                            ) : (
                              <Globe2 className="w-3 h-3 text-[#c0c6de] shrink-0" />
                            )}
                            <span className="truncate">
                              {s.fromAsset} → {s.toAsset}
                            </span>
                          </div>
                          <div className="text-[11px] font-mono text-[#909097] tabular-nums mt-0.5">
                            {s.amountInFormatted} {s.fromAsset} · {formatRelativeTime(s.settledAt)}
                          </div>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <span className="text-xs font-mono tabular-nums text-[#e5e2e3]">
                            {formatUsdCompact(s.amountUsd)}
                          </span>
                          {s.explorerUrl && (
                            <a
                              href={s.explorerUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              aria-label="Open explorer proof"
                              className="w-6 h-6 rounded-full bg-white/[0.05] hover:bg-white/10 flex items-center justify-center text-[#c0c6de] transition"
                            >
                              <ArrowUpRight className="w-3.5 h-3.5" />
                            </a>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* 1-tap Swap CTA */}
              <Link
                href="/#swap"
                className="w-full h-11 rounded-full bg-[#c0c6de] text-[#0e0e0f] text-sm font-semibold inline-flex items-center justify-between pl-5 pr-1.5 hover:brightness-105 active:scale-[0.98] transition"
              >
                <span>
                  {chain
                    ? `Swap on ${chainVisual(chain.id).name}`
                    : corridor
                    ? `Swap ${chainVisual(corridor.fromChain).code} to ${chainVisual(corridor.toChain).code}`
                    : "Launch App"}
                </span>
                <span className="w-8 h-8 rounded-full bg-[#0e0e0f] text-[#e5e2e3] flex items-center justify-center">
                  <ArrowUpRight className="w-4 h-4" />
                </span>
              </Link>
            </div>
          </motion.aside>
        </>
      )}
    </AnimatePresence>
  );
}
