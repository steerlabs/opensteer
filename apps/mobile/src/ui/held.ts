import { useEffect, useRef, useState } from "react";
import type { EdgeInsets } from "../layout.js";
import type { TopBand } from "./top-band.js";

/**
 * Keeps the last value observed while `hold` was false, freezing layout inputs across a transient
 * state (such as address editing or a status-bar veil) and releasing them as soon as `hold` clears.
 */
export function useHeld<T>(value: T, hold: boolean): T {
  const held = useRef(value);
  if (!hold) held.current = value;
  return hold ? held.current : value;
}

type VeilPhase = "visible" | "veiled" | "restoring";

interface VeiledGeometryState {
  readonly band: TopBand;
  readonly geometry: string;
  readonly insets: EdgeInsets;
  readonly phase: VeilPhase;
}

const defaultRestoreTimeoutMs = 450;

/**
 * Manages the status-bar veil's `visible -> veiled -> restoring -> visible` geometry lifecycle
 * without render-time ref mutations:
 * - While `wantVeil` is true and the pane stands in the top band (or is already veiled), requests
 *   the veil and holds the last committed visible `{ band, insets }`.
 * - When `wantVeil` clears, stays in `"restoring"` holding the committed visible geometry until
 *   UIKit confirms `liveBand.inBand === true`, the pane's `geometry` genuinely changes (rotation,
 *   fold, split), or a brief safety timeout expires.
 */
export function useVeiledGeometry(input: {
  readonly geometry: string;
  readonly liveBand: TopBand;
  readonly liveInsets: EdgeInsets;
  readonly restoreTimeoutMs?: number;
  readonly wantVeil: boolean;
}): {
  readonly band: TopBand;
  readonly holding: boolean;
  readonly insets: EdgeInsets;
  readonly veil: boolean;
} {
  const {
    geometry,
    liveBand,
    liveInsets,
    restoreTimeoutMs = defaultRestoreTimeoutMs,
    wantVeil,
  } = input;
  const [state, setState] = useState<VeiledGeometryState>(() => ({
    band: liveBand,
    geometry,
    insets: liveInsets,
    phase: wantVeil && liveBand.inBand ? "veiled" : "visible",
  }));

  const geometryChanged = state.geometry !== geometry;
  let nextPhase: VeilPhase = state.phase;
  if (geometryChanged) {
    nextPhase = wantVeil && liveBand.inBand ? "veiled" : "visible";
  } else if (wantVeil) {
    if (state.phase === "veiled" || state.phase === "restoring" || liveBand.inBand) {
      nextPhase = "veiled";
    } else {
      nextPhase = "visible";
    }
  } else if (state.phase === "veiled" || state.phase === "restoring") {
    nextPhase = liveBand.inBand ? "visible" : "restoring";
  } else {
    nextPhase = "visible";
  }

  const holding = nextPhase !== "visible";
  const nextBand = holding && !geometryChanged ? state.band : liveBand;
  const nextInsets = holding && !geometryChanged ? state.insets : liveInsets;

  if (
    state.phase !== nextPhase ||
    state.geometry !== geometry ||
    (!holding && (state.band !== liveBand || state.insets !== liveInsets))
  ) {
    setState({
      band: nextBand,
      geometry,
      insets: nextInsets,
      phase: nextPhase,
    });
  }

  useEffect(() => {
    if (nextPhase !== "restoring") return;
    const timer = setTimeout(() => {
      setState((current) =>
        current.phase === "restoring"
          ? { band: liveBand, geometry, insets: liveInsets, phase: "visible" }
          : current,
      );
    }, restoreTimeoutMs);
    return () => clearTimeout(timer);
  }, [geometry, liveBand, liveInsets, nextPhase, restoreTimeoutMs]);

  return {
    band: nextBand,
    holding,
    insets: nextInsets,
    veil: nextPhase === "veiled",
  };
}
