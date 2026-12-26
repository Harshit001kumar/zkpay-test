"use client";

import React, { useMemo, useState, useEffect } from "react";
import { motion, useReducedMotion } from "framer-motion";
import { chainVisual } from "@/lib/chainVisuals";
import {
  type PublicChainTelemetry,
  type PublicCorridorTelemetry,
  type SelectedEntity,
  formatUsdCompact,
} from "./types";

interface KineticFlowCanvasProps {
  chains: PublicChainTelemetry[];
  corridors: PublicCorridorTelemetry[];
  selected: SelectedEntity;
  onSelect: (entity: SelectedEntity) => void;
  pulseTrigger: number;
  loading?: boolean;
}

interface NodePos {
  x: number;
  y: number;
}

// Desktop 1200x760 orbital constellation: intentionally asymmetric radial breathing room
const DESKTOP_CENTER: NodePos = { x: 600, y: 380 };
const DESKTOP_RADIUS_X = 390;
const DESKTOP_RADIUS_Y = 232;
const DESKTOP_CHAIN_ORDER = [
  "base",
  "sol",
  "polygon",
  "ltc",
  "tron",
  "bsc",
  "eth",
  "btc",
];

// Mobile 400x660 portrait constellation: clean 2-wing vertical diamond for 1-thumb tapping
const MOBILE_CENTER: NodePos = { x: 200, y: 330 };
const MOBILE_POSITIONS: Record<string, NodePos> = {
  base: { x: 96, y: 120 },
  sol: { x: 304, y: 120 },
  polygon: { x: 68, y: 256 },
  ltc: { x: 332, y: 256 },
  eth: { x: 68, y: 404 },
  btc: { x: 332, y: 404 },
  bsc: { x: 96, y: 540 },
  tron: { x: 304, y: 540 },
};

function buildDesktopPositions(): Record<string, NodePos> {
  const out: Record<string, NodePos> = {};
  DESKTOP_CHAIN_ORDER.forEach((id, idx) => {
    const angle = (-Math.PI / 2) + (idx * (Math.PI * 2)) / DESKTOP_CHAIN_ORDER.length;
    out[id] = {
      x: Math.round(DESKTOP_CENTER.x + Math.cos(angle) * DESKTOP_RADIUS_X),
      y: Math.round(DESKTOP_CENTER.y + Math.sin(angle) * DESKTOP_RADIUS_Y),
    };
  });
  return out;
}

const DESKTOP_POSITIONS = buildDesktopPositions();

function buildArcPath(from: NodePos, to: NodePos, center: NodePos, curveOffset = 0.24): string {
  const mx = (from.x + to.x) / 2;
  const my = (from.y + to.y) / 2;
  // Bend gently toward the core for cohesive orbital flow
  const cx = mx + (center.x - mx) * curveOffset;
  const cy = my + (center.y - my) * curveOffset;
  return `M ${from.x} ${from.y} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${to.x} ${to.y}`;
}

export default function KineticFlowCanvas({
  chains,
  corridors,
  selected,
  onSelect,
  pulseTrigger,
  loading = false,
}: KineticFlowCanvasProps) {
  const reduce = useReducedMotion();
  const [hovered, setHovered] = useState<SelectedEntity>(null);
  const [isMobile, setIsMobile] = useState(false);

  useEffect(() => {
    const mq = window.matchMedia("(max-width: 767px)");
    const update = () => setIsMobile(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);

  const positions = isMobile ? MOBILE_POSITIONS : DESKTOP_POSITIONS;
  const center = isMobile ? MOBILE_CENTER : DESKTOP_CENTER;
  const viewBox = isMobile ? "0 0 400 660" : "0 0 1200 760";

  const focus = hovered || selected;

  const chainById = useMemo(() => {
    const map = new Map<string, PublicChainTelemetry>();
    chains.forEach((c) => map.set(c.id, c));
    return map;
  }, [chains]);

  const maxCorridorVol = useMemo(() => {
    let m = 0;
    for (const c of corridors) {
      if (c.volumeUsd > m) m = c.volumeUsd;
    }
    return m || 1;
  }, [corridors]);

  const visibleCorridors = useMemo(() => {
    return corridors
      .filter((c) => c.fromChain !== c.toChain && positions[c.fromChain] && positions[c.toChain])
      .slice(0, 18);
  }, [corridors, positions]);

  const connectedChains = useMemo(() => {
    const set = new Set<string>();
    if (!focus) return set;
    if (focus.type === "chain") {
      set.add(focus.id);
      for (const c of visibleCorridors) {
        if (c.fromChain === focus.id || c.toChain === focus.id) {
          set.add(c.fromChain);
          set.add(c.toChain);
        }
      }
    } else {
      const corr = visibleCorridors.find((c) => c.id === focus.id);
      if (corr) {
        set.add(corr.fromChain);
        set.add(corr.toChain);
      }
    }
    return set;
  }, [focus, visibleCorridors]);

  const isCorridorHighlighted = (c: PublicCorridorTelemetry): boolean => {
    if (!focus) return true;
    if (focus.type === "corridor") return c.id === focus.id;
    return c.fromChain === focus.id || c.toChain === focus.id;
  };

  const isNodeHighlighted = (id: string): boolean => {
    if (!focus) return true;
    return connectedChains.has(id);
  };

  const nodeRadius = isMobile ? 28 : 34;
  const coreRadius = isMobile ? 38 : 52;

  return (
    <div
      className="relative w-full h-full flex items-center justify-center select-none"
      onClick={() => onSelect(null)}
    >
      {/* Subtle architectural radial atmosphere (Obsidian Void, zero purple glow) */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0"
        style={{
          background:
            "radial-gradient(ellipse 56% 48% at 50% 50%, rgba(192,198,222,0.065) 0%, rgba(14,14,15,0) 70%)",
        }}
      />

      <svg
        viewBox={viewBox}
        preserveAspectRatio="xMidYMid meet"
        className="relative z-10 w-full h-full max-w-[1360px] max-h-[820px]"
        role="img"
        aria-label="ZkPay live cross-chain liquidity and swap flow constellation"
      >
        <defs>
          <radialGradient id="zkCoreGlow" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="rgba(192,198,222,0.22)" />
            <stop offset="65%" stopColor="rgba(192,198,222,0.04)" />
            <stop offset="100%" stopColor="rgba(14,14,15,0)" />
          </radialGradient>
          <linearGradient id="arcInstant" x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="#34d399" stopOpacity="0.25" />
            <stop offset="50%" stopColor="#34d399" stopOpacity="0.95" />
            <stop offset="100%" stopColor="#34d399" stopOpacity="0.25" />
          </linearGradient>
          <linearGradient id="arcCross" x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="#c0c6de" stopOpacity="0.18" />
            <stop offset="50%" stopColor="#c0c6de" stopOpacity="0.82" />
            <stop offset="100%" stopColor="#c0c6de" stopOpacity="0.18" />
          </linearGradient>
          <filter id="packetGlow" x="-60%" y="-60%" width="220%" height="220%">
            <feGaussianBlur stdDeviation="2.5" result="blur" />
            <feMerge>
              <feMergeNode in="blur" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
        </defs>

        {/* Orbital precision rings */}
        <g aria-hidden="true" className="pointer-events-none">
          {isMobile ? (
            <>
              <circle
                cx={center.x}
                cy={center.y}
                r={118}
                fill="none"
                stroke="rgba(229,226,227,0.05)"
                strokeWidth="1"
                strokeDasharray="3 6"
              />
              <circle
                cx={center.x}
                cy={center.y}
                r={186}
                fill="none"
                stroke="rgba(229,226,227,0.035)"
                strokeWidth="1"
              />
            </>
          ) : (
            <>
              <ellipse
                cx={center.x}
                cy={center.y}
                rx={DESKTOP_RADIUS_X}
                ry={DESKTOP_RADIUS_Y}
                fill="none"
                stroke="rgba(229,226,227,0.06)"
                strokeWidth="1"
                strokeDasharray="4 8"
              />
              <ellipse
                cx={center.x}
                cy={center.y}
                rx={210}
                ry={128}
                fill="none"
                stroke="rgba(229,226,227,0.04)"
                strokeWidth="1"
              />
            </>
          )}
        </g>

        {/* Ambient faint spokes to ZkPay Core */}
        <g aria-hidden="true" className="pointer-events-none">
          {Object.entries(positions).map(([id, pos]) => {
            const c = chainById.get(id);
            const active = isNodeHighlighted(id);
            const isPool = Boolean(c?.hasInstantPool);
            return (
              <line
                key={`spoke-${id}`}
                x1={center.x}
                y1={center.y}
                x2={pos.x}
                y2={pos.y}
                stroke={isPool ? "rgba(52,211,153,0.16)" : "rgba(229,226,227,0.07)"}
                strokeWidth={isPool ? 1.25 : 0.8}
                strokeDasharray={isPool ? "none" : "2 6"}
                opacity={focus ? (active ? 0.85 : 0.16) : 0.7}
                style={{ transition: "opacity 240ms ease" }}
              />
            );
          })}
        </g>

        {/* Active corridor Bezier filaments */}
        <g>
          {visibleCorridors.map((corr, idx) => {
            const from = positions[corr.fromChain];
            const to = positions[corr.toChain];
            const isInstant = corr.instantCount > 0;
            const highlighted = isCorridorHighlighted(corr);
            const weight = Math.max(1.2, Math.min(4.2, 1.2 + (corr.volumeUsd / maxCorridorVol) * 3));
            const pathD = buildArcPath(from, to, center, isInstant ? 0.34 : 0.2);
            const durationSec = Math.max(2.6, 5.2 - (corr.volumeUsd / maxCorridorVol) * 2.2);

            return (
              <g
                key={corr.id}
                className="cursor-pointer"
                opacity={focus ? (highlighted ? 1 : 0.12) : 0.82}
                style={{ transition: "opacity 240ms ease" }}
                onMouseEnter={() => setHovered({ type: "corridor", id: corr.id })}
                onMouseLeave={() => setHovered(null)}
                onClick={(e) => {
                  e.stopPropagation();
                  onSelect({ type: "corridor", id: corr.id });
                }}
              >
                {/* Invisible wider hit target for effortless tapping */}
                <path d={pathD} fill="none" stroke="transparent" strokeWidth={18} />

                {/* Visible filament */}
                <path
                  d={pathD}
                  fill="none"
                  stroke={isInstant ? "url(#arcInstant)" : "url(#arcCross)"}
                  strokeWidth={highlighted && focus ? weight + 0.8 : weight}
                  strokeLinecap="round"
                />

                {/* Traveling kinetic light packet */}
                {!reduce && (
                  <circle
                    r={isInstant ? 3.2 : 2.6}
                    fill={isInstant ? "#34d399" : "#e5e2e3"}
                    filter="url(#packetGlow)"
                  >
                    <animateMotion
                      key={`${corr.id}-${pulseTrigger}`}
                      dur={`${pulseTrigger > 0 ? Math.max(1.4, durationSec * 0.55) : durationSec}s`}
                      begin={`${(idx % 6) * 0.45}s`}
                      repeatCount="indefinite"
                      path={pathD}
                    />
                  </circle>
                )}
              </g>
            );
          })}
        </g>

        {/* Central ZkPay Core (Double-Bezel instrument) */}
        <g
          className="pointer-events-none"
          aria-hidden="true"
        >
          <circle cx={center.x} cy={center.y} r={coreRadius * 2.1} fill="url(#zkCoreGlow)" />

          {/* Replay pulse shockwave ring */}
          {!reduce && (
            <motion.circle
              key={`pulse-${pulseTrigger}`}
              cx={center.x}
              cy={center.y}
              r={coreRadius + 6}
              fill="none"
              stroke="#34d399"
              strokeWidth={1.25}
              initial={{ r: coreRadius + 4, opacity: pulseTrigger > 0 ? 0.85 : 0.35 }}
              animate={{ r: coreRadius + (isMobile ? 54 : 84), opacity: 0 }}
              transition={{ duration: pulseTrigger > 0 ? 1.1 : 3.2, ease: "easeOut", repeat: pulseTrigger > 0 ? 0 : Infinity }}
            />
          )}

          {/* Outer shell */}
          <circle
            cx={center.x}
            cy={center.y}
            r={coreRadius + 7}
            fill="rgba(255,255,255,0.03)"
            stroke="rgba(229,226,227,0.14)"
            strokeWidth={1}
          />
          {/* Inner recessed core */}
          <circle
            cx={center.x}
            cy={center.y}
            r={coreRadius}
            fill="#0e0e0f"
            stroke="rgba(192,198,222,0.32)"
            strokeWidth={1.2}
          />
          <text
            x={center.x}
            y={center.y - (isMobile ? 3 : 5)}
            textAnchor="middle"
            className="fill-[#e5e2e3] font-semibold tracking-tight"
            style={{ fontSize: isMobile ? 14 : 18 }}
          >
            ZkPay
          </text>
          <text
            x={center.x}
            y={center.y + (isMobile ? 13 : 16)}
            textAnchor="middle"
            className="fill-[#34d399] font-mono uppercase tracking-[0.18em]"
            style={{ fontSize: isMobile ? 7.5 : 9 }}
          >
            {loading ? "SYNC" : "CORE"}
          </text>
        </g>

        {/* Interactive Chain Nodes */}
        <g>
          {Object.entries(positions).map(([id, pos]) => {
            const visual = chainVisual(id);
            const stat = chainById.get(id);
            const highlighted = isNodeHighlighted(id);
            const isSelected = selected?.type === "chain" && selected.id === id;
            const isPool = Boolean(stat?.hasInstantPool);
            const hasActivity = (stat?.swapCount || 0) > 0;
            const ringColor = isSelected
              ? "#e5e2e3"
              : isPool
              ? "#34d399"
              : hasActivity
              ? "rgba(192,198,222,0.48)"
              : "rgba(229,226,227,0.14)";

            return (
              <g
                key={id}
                transform={`translate(${pos.x}, ${pos.y})`}
                className="cursor-pointer outline-none"
                role="button"
                tabIndex={0}
                aria-label={`${visual.name} node, ${formatUsdCompact(stat?.totalVolumeUsd || 0)} volume`}
                opacity={focus ? (highlighted ? 1 : 0.24) : 1}
                style={{ transition: "opacity 240ms ease" }}
                onMouseEnter={() => setHovered({ type: "chain", id })}
                onMouseLeave={() => setHovered(null)}
                onClick={(e) => {
                  e.stopPropagation();
                  onSelect({ type: "chain", id });
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onSelect({ type: "chain", id });
                  }
                }}
              >
                {/* Outer Double-Bezel ring */}
                <circle
                  r={nodeRadius + (isSelected ? 8 : 6)}
                  fill={isSelected ? "rgba(229,226,227,0.06)" : "rgba(255,255,255,0.025)"}
                  stroke={ringColor}
                  strokeWidth={isSelected ? 1.8 : 1}
                />
                {/* Inner Obsidian disk */}
                <circle
                  r={nodeRadius}
                  fill="#131315"
                  stroke="rgba(229,226,227,0.08)"
                  strokeWidth={1}
                />
                {/* Subtle brand dot */}
                <circle
                  cx={0}
                  cy={isMobile ? -11 : -14}
                  r={isMobile ? 2.5 : 3}
                  fill={visual.color}
                />
                {/* Chain code */}
                <text
                  y={isMobile ? 3 : 4}
                  textAnchor="middle"
                  className="fill-[#e5e2e3] font-semibold tracking-tight"
                  style={{ fontSize: isMobile ? 11 : 12.5 }}
                >
                  {visual.code}
                </text>
                {/* Compact volume readout */}
                <text
                  y={isMobile ? 16 : 19}
                  textAnchor="middle"
                  className="fill-[#909097] font-mono tabular-nums"
                  style={{ fontSize: isMobile ? 8 : 9 }}
                >
                  {stat && stat.totalVolumeUsd > 0 ? formatUsdCompact(stat.totalVolumeUsd) : isPool ? "POOL" : "LIVE"}
                </text>

                {/* Instant Pool emerald status beacon */}
                {isPool && (
                  <g transform={`translate(${nodeRadius - 4}, ${-(nodeRadius - 4)})`}>
                    <circle
                      r={5.5}
                      fill="#0e0e0f"
                    />
                    <circle
                      r={3.2}
                      fill={stat?.poolStatus === "PAUSED" ? "#909097" : stat?.poolStatus === "LOW" ? "#f59e0b" : "#34d399"}
                    />
                  </g>
                )}
              </g>
            );
          })}
        </g>
      </svg>

      {/* Whisper legend bottom-left on desktop */}
      <div className="hidden md:flex items-center gap-5 absolute left-7 bottom-8 z-20 pointer-events-none text-[11px] font-mono text-[#909097] uppercase tracking-[0.14em]">
        <span className="inline-flex items-center gap-2">
          <span className="w-2 h-2 rounded-full bg-[#34d399]" />
          Instant Pool
        </span>
        <span className="inline-flex items-center gap-2">
          <span className="w-2 h-2 rounded-full bg-[#c0c6de]" />
          Cross-Chain
        </span>
        <span className="text-[#606068]">Tap any node or filament to inspect</span>
      </div>
    </div>
  );
}
