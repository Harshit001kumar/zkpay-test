"use client";

import React, { useMemo, useState } from "react";
import { motion, useReducedMotion } from "framer-motion";
import { ArrowRight, Zap } from "lucide-react";
import { chainVisual } from "@/lib/chainVisuals";
import {
  type PublicChainTelemetry,
  type PublicCorridorTelemetry,
  type SelectedEntity,
  formatUsdCompact,
} from "./types";

interface RadarLockMatrixProps {
  chains: PublicChainTelemetry[];
  corridors: PublicCorridorTelemetry[];
  selected: SelectedEntity;
  onSelect: (entity: SelectedEntity) => void;
  sweepTrigger: number;
  loading?: boolean;
}

const MATRIX_CHAIN_IDS = [
  "base",
  "sol",
  "polygon",
  "ltc",
  "btc",
  "eth",
  "bsc",
  "tron",
] as const;

export default function RadarLockMatrix({
  chains,
  corridors,
  selected,
  onSelect,
  sweepTrigger,
  loading = false,
}: RadarLockMatrixProps) {
  const reduce = useReducedMotion();
  const [hoveredCell, setHoveredCell] = useState<string | null>(null);

  const corridorById = useMemo(() => {
    const map = new Map<string, PublicCorridorTelemetry>();
    for (const c of corridors) {
      map.set(c.id, c);
    }
    return map;
  }, [corridors]);

  const chainById = useMemo(() => {
    const map = new Map<string, PublicChainTelemetry>();
    for (const c of chains) {
      map.set(c.id, c);
    }
    return map;
  }, [chains]);

  const maxVolume = useMemo(() => {
    let m = 0;
    for (const c of corridors) {
      if (c.volumeUsd > m) m = c.volumeUsd;
    }
    return m || 1;
  }, [corridors]);

  // Determine active crosshair coordinates from hover or selection
  const activeKey =
    hoveredCell ||
    (selected?.type === "corridor" ? selected.id : null);
  const [activeFrom, activeTo] = activeKey ? activeKey.split("->") : [null, null];
  const activeCorridor = activeKey ? corridorById.get(activeKey) || null : null;

  return (
    <div className="w-full max-w-[920px] mx-auto px-3 sm:px-6 flex flex-col gap-3">
      {/* Compact axis legend & status header */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono uppercase tracking-[0.14em] text-[#909097]">
        <div className="flex items-center gap-2">
          <span className="text-[#e5e2e3] font-medium">FROM × TO</span>
          <span className="text-[#606068]">//</span>
          <span>{loading ? "SYNCING" : `${corridors.length} ACTIVE`}</span>
        </div>
        <div className="flex items-center gap-4">
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2 h-2 rounded-[2px] bg-[#34d399]" />
            Instant
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2 h-2 rounded-[2px] bg-[#c0c6de]" />
            Cross-Chain
          </span>
        </div>
      </div>

      {/* Double-Bezel architectural matrix container */}
      <div className="relative p-1.5 sm:p-2 rounded-[24px] bg-white/[0.03] border border-white/10 ring-1 ring-white/5 overflow-hidden">
        <div className="relative rounded-[18px] bg-[#0e0e0f] shadow-[inset_0_1px_1px_rgba(255,255,255,0.1)] p-3 sm:p-5 overflow-hidden">
          {/* Animated radar sweep beam */}
          {!reduce && sweepTrigger > 0 && (
            <motion.div
              key={`sweep-${sweepTrigger}`}
              aria-hidden="true"
              initial={{ x: "-110%", opacity: 0.9 }}
              animate={{ x: "110%", opacity: 0 }}
              transition={{ duration: 1.05, ease: "easeInOut" }}
              className="pointer-events-none absolute inset-y-0 left-0 w-1/2 z-20"
              style={{
                background:
                  "linear-gradient(90deg, rgba(52,211,153,0) 0%, rgba(52,211,153,0.16) 75%, rgba(52,211,153,0.5) 100%)",
              }}
            />
          )}

          {/* Horizontally scrollable on very narrow screens with sticky FROM labels */}
          <div className="overflow-x-auto pb-1 -mx-1 px-1">
            <div className="grid grid-cols-[54px_repeat(8,minmax(38px,1fr))] sm:grid-cols-[68px_repeat(8,minmax(0,1fr))] gap-1.5 sm:gap-2 min-w-[398px] sm:min-w-0">
              {/* Top-left corner origin label */}
              <div className="sticky left-0 z-10 bg-[#0e0e0f] flex items-end justify-end pr-2 pb-1 text-[10px] font-mono uppercase tracking-[0.12em] text-[#606068]">
                TO
              </div>

              {/* Column headers (Destination chains) */}
              {MATRIX_CHAIN_IDS.map((toId) => {
                const v = chainVisual(toId);
                const isColLocked = activeTo === toId;
                return (
                  <div
                    key={`col-${toId}`}
                    className={`flex flex-col items-center justify-end gap-1 pb-1 text-[10px] sm:text-[11px] font-mono tracking-[0.08em] transition-colors ${
                      isColLocked ? "text-[#e5e2e3] font-semibold" : "text-[#909097]"
                    }`}
                  >
                    <span
                      className="w-1.5 h-1.5 rounded-full transition-transform"
                      style={{
                        backgroundColor: v.color,
                        transform: isColLocked ? "scale(1.35)" : "scale(1)",
                        opacity: isColLocked ? 1 : 0.7,
                      }}
                    />
                    <span>{v.code}</span>
                  </div>
                );
              })}

              {/* Matrix rows (Origin chains) */}
              {MATRIX_CHAIN_IDS.map((fromId) => {
                const fromVis = chainVisual(fromId);
                const fromStat = chainById.get(fromId);
                const isRowLocked = activeFrom === fromId;

                return (
                  <React.Fragment key={`row-${fromId}`}>
                    {/* Sticky FROM row header */}
                    <button
                      type="button"
                      onClick={() => onSelect({ type: "chain", id: fromId })}
                      className={`sticky left-0 z-10 bg-[#0e0e0f] pr-2 flex items-center justify-end gap-1.5 text-[10px] sm:text-[11px] font-mono tracking-[0.08em] transition-colors cursor-pointer ${
                        isRowLocked
                          ? "text-[#e5e2e3] font-semibold"
                          : "text-[#909097] hover:text-[#e5e2e3]"
                      }`}
                      aria-label={`Inspect ${fromVis.name}`}
                    >
                      {fromStat?.hasInstantPool && (
                        <span
                          className="w-1 h-1 rounded-full bg-[#34d399]"
                          title="Instant Pool"
                        />
                      )}
                      <span>{fromVis.code}</span>
                    </button>

                    {/* Corridor cells */}
                    {MATRIX_CHAIN_IDS.map((toId) => {
                      if (fromId === toId) {
                        return (
                          <div
                            key={`${fromId}->${toId}`}
                            aria-hidden="true"
                            className="h-10 sm:h-12 md:h-14 rounded-lg border border-white/[0.04] bg-white/[0.015] relative overflow-hidden"
                            style={{
                              backgroundImage:
                                "repeating-linear-gradient(-45deg, transparent, transparent 5px, rgba(229,226,227,0.035) 5px, rgba(229,226,227,0.035) 6px)",
                            }}
                          />
                        );
                      }

                      const key = `${fromId}->${toId}`;
                      const corr = corridorById.get(key);
                      const isLocked = activeKey === key;
                      const isSelected = selected?.type === "corridor" && selected.id === key;
                      const inCrosshair =
                        activeKey !== null && (fromId === activeFrom || toId === activeTo);
                      const isInstant = Boolean(corr && corr.instantCount > 0);
                      const intensity = corr
                        ? Math.max(0.2, Math.min(0.85, 0.2 + (corr.volumeUsd / maxVolume) * 0.65))
                        : 0;

                      const cellBg = corr
                        ? isInstant
                          ? `rgba(52, 211, 153, ${intensity.toFixed(2)})`
                          : `rgba(192, 198, 222, ${(intensity * 0.85).toFixed(2)})`
                        : inCrosshair
                        ? "rgba(255, 255, 255, 0.045)"
                        : "rgba(255, 255, 255, 0.018)";

                      const borderClass = isSelected
                        ? "border-[#e5e2e3] shadow-[0_0_0_1px_rgba(229,226,227,0.5)]"
                        : isLocked
                        ? "border-[#e5e2e3]/80"
                        : inCrosshair
                        ? "border-white/20"
                        : corr
                        ? isInstant
                          ? "border-[#34d399]/35"
                          : "border-[#c0c6de]/25"
                        : "border-white/[0.06]";

                      return (
                        <button
                          key={key}
                          type="button"
                          onMouseEnter={() => setHoveredCell(key)}
                          onMouseLeave={() => setHoveredCell(null)}
                          onFocus={() => setHoveredCell(key)}
                          onBlur={() => setHoveredCell(null)}
                          onClick={() => onSelect({ type: "corridor", id: key })}
                          style={{ backgroundColor: cellBg }}
                          aria-label={
                            corr
                              ? `${fromVis.code} to ${chainVisual(toId).code}: ${formatUsdCompact(corr.volumeUsd)}, ${corr.count} swaps`
                              : `${fromVis.code} to ${chainVisual(toId).code}: no swaps in window`
                          }
                          className={`group relative h-10 sm:h-12 md:h-14 rounded-lg border ${borderClass} flex flex-col items-center justify-center cursor-pointer transition-all duration-150 focus:outline-none`}
                        >
                          {corr ? (
                            <>
                              <span
                                className={`text-[10px] sm:text-[11px] font-mono tabular-nums font-semibold leading-none ${
                                  isInstant && intensity > 0.45
                                    ? "text-[#0e0e0f]"
                                    : !isInstant && intensity > 0.55
                                    ? "text-[#0e0e0f]"
                                    : "text-[#e5e2e3]"
                                }`}
                              >
                                {corr.count}
                              </span>
                              <span
                                className={`hidden sm:inline text-[9px] font-mono tabular-nums mt-0.5 leading-none ${
                                  (isInstant && intensity > 0.45) || (!isInstant && intensity > 0.55)
                                    ? "text-[#0e0e0f]/80"
                                    : "text-[#e5e2e3]/80"
                                }`}
                              >
                                {formatUsdCompact(corr.volumeUsd)}
                              </span>
                            </>
                          ) : (
                            <span
                              className={`w-1 h-1 rounded-full transition-opacity ${
                                inCrosshair ? "bg-white/30 opacity-100" : "bg-white/10 opacity-40"
                              }`}
                            />
                          )}
                        </button>
                      );
                    })}
                  </React.Fragment>
                );
              })}
            </div>
          </div>

          {/* Locked Target Telemetry Readout Bar */}
          <div className="mt-4 pt-3 border-t border-white/[0.08] flex flex-wrap items-center justify-between gap-2 text-xs font-mono">
            {activeFrom && activeTo ? (
              <>
                <div className="flex items-center gap-2 text-[#e5e2e3]">
                  <span className="text-[10px] uppercase tracking-[0.14em] text-[#909097]">
                    Locked
                  </span>
                  <span className="font-semibold">{chainVisual(activeFrom).code}</span>
                  <ArrowRight className="w-3.5 h-3.5 text-[#909097]" />
                  <span className="font-semibold">{chainVisual(activeTo).code}</span>
                  {activeCorridor && activeCorridor.instantCount > 0 && (
                    <span className="inline-flex items-center gap-1 text-[10px] uppercase tracking-[0.1em] text-[#34d399]">
                      <Zap className="w-3 h-3" />
                      Instant
                    </span>
                  )}
                </div>
                <div className="tabular-nums text-[#c6c6cd]">
                  {activeCorridor
                    ? `${formatUsdCompact(activeCorridor.volumeUsd)} · ${activeCorridor.count} tx · ${activeCorridor.sharePct}% share`
                    : "No settled swaps in window · tap to swap"}
                </div>
              </>
            ) : (
              <>
                <span className="text-[#909097]">
                  Hover or tap any coordinate to lock a corridor
                </span>
                <span className="text-[#606068] tabular-nums">8 × 8 MATRIX</span>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
