/**
 * The seam between the native media provider (which owns Mac window captures on the media plane)
 * and display control (which carries a person's input to the window a capture shows).
 *
 * A capture is one exact Mac window target on one integrations route, started by the media plane
 * when a viewer first needs its picture and stopped when the last one leaves (after its warm
 * linger). Control never starts a capture: input reaches the helper only through the capture that
 * is live for that exact target, addressed by the capture's `streamId`, and only at the geometry
 * generation of a picture that capture produced.
 */
import type { UserId } from "@opensteer/core";
import type {
  DisplayProducerSource,
  DisplayStreamId,
  NativeWindowTarget,
  RunnerAuxiliaryFrameFence,
} from "@opensteer/protocol";
import type { ComputerTargetId } from "../computer-apps/computer-app-hub.js";

/** One exact capture target: the window a helper binding names, on one integrations route. */
export interface NativeCaptureTarget {
  /** Stable key of the exact target: route, fence and binding. Equal keys share one capture. */
  readonly targetKey: string;
  readonly runnerId: ComputerTargetId;
  readonly fence: RunnerAuxiliaryFrameFence & { readonly module: "integrations" };
  readonly target: NativeWindowTarget;
}

export interface NativeCapture extends NativeCaptureTarget {
  /** The helper's capture incarnation; owner input is addressed to it. */
  readonly streamId: DisplayStreamId;
  /** Producer sources the capture currently serves (the helper admits owner input only for these). */
  readonly sources: readonly DisplayProducerSource[];
  /**
   * The geometry generation of the capture's current picture (media epoch and CONFIG
   * geometryRevision, once its keyframe arrived), or null while it has none: before its first
   * picture, while it is protected (until a newer CONFIG and keyframe), and after it failed.
   */
  readonly generation: number | null;
}

export interface NativeCaptures {
  /**
   * Resolves a producer source the caller has already authorized for `ownerId` to its exact
   * capture target, or null when it has none now (not live, or not resolvable).
   */
  resolve(input: {
    readonly ownerId: UserId;
    readonly runnerId: ComputerTargetId;
    readonly source: DisplayProducerSource;
  }): Promise<NativeCaptureTarget | null>;
  /** The live capture of an exact target, or null when none is live. */
  capture(targetKey: string): NativeCapture | null;
  /** Called with a target key whenever its capture starts, stops, or changes generation or sources. */
  subscribe(listener: (targetKey: string) => void): () => void;
}
