import type { Metadata } from "next";
import LiveObservatoryClient from "@/components/live/LiveObservatoryClient";

export const metadata: Metadata = {
  title: "ZkPay Live Network | Real-Time Cross-Chain Observatory",
  description:
    "Interactive kinetic flow map of live ZkPay cross-chain volume, instant liquidity pool depth, active corridors, and anonymized on-chain settlements.",
};

export const dynamic = "force-dynamic";

export default function LiveProtocolPage() {
  return <LiveObservatoryClient />;
}
