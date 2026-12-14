import { WindowIdSchema } from "@opensteer/core";
import { z } from "zod";
import {
  DisplayDemandSchema,
  DisplayProducerSourceSchema,
  DisplayStreamIdSchema,
  NativeWindowTargetSchema,
  MacDisplayWarmSchema,
  DisplayMaxLongSideSchema,
  DisplayInputSchema,
  DisplayInputResultSchema,
  DisplayEditingSchema,
  DisplayClipboardSchema,
  OwnerViewDisplaySourceSchema,
  DisplayStreamStateSchema,
  DisplayStreamReasonSchema,
} from "./display-stream.js";

export const MacOwnerSourceSchema = OwnerViewDisplaySourceSchema;
export const MacVideoProfileSchema = z
  .number()
  .int()
  .positive()
  .transform((value) => (value === 1 ? (1 as const) : undefined))
  .optional();

/**
 * Owner input version 2 is shared input: the person's batches go into an app
 * alongside the agent's actions. Version 1 was an exclusive Take over lease and
 * is read as unsupported.
 */
export const macOwnerInputVersion = 2;
export const MacOwnerInputVersionSchema = z
  .number()
  .int()
  .positive()
  .transform((value) => (value === macOwnerInputVersion ? macOwnerInputVersion : undefined))
  .optional();
/** The person's input for one owner view, in the Host's single person lane for its stream. */
export const MacOwnerInputParamsSchema = z.strictObject({
  streamId: DisplayStreamIdSchema,
  source: MacOwnerSourceSchema,
  ...DisplayInputSchema.shape,
});
/** The viewer holding the person lane left mid-gesture: release what it holds and drop the rest. */
export const MacOwnerInputResetParamsSchema = z.strictObject({
  streamId: DisplayStreamIdSchema,
  source: MacOwnerSourceSchema,
});
export const MacOwnerInputMessageSchema = z.union([
  DisplayInputResultSchema,
  DisplayEditingSchema,
  DisplayClipboardSchema,
]);
export const MacOwnerInputEventSchema = z.strictObject({
  streamId: DisplayStreamIdSchema,
  source: MacOwnerSourceSchema,
  message: MacOwnerInputMessageSchema,
});

/**
 * `expectedWindowId` (task sessions only) asks the helper to resolve only if its current capture
 * target for that session is exactly this window; otherwise it refuses with `window-not-current`.
 */
export const MacDisplayResolveParamsSchema = z
  .strictObject({
    source: DisplayProducerSourceSchema,
    ownerInputVersion: MacOwnerInputVersionSchema,
    expectedWindowId: WindowIdSchema.optional(),
  })
  .refine(
    (params) => params.expectedWindowId === undefined || params.source.kind === "task-session",
    "Only a task-session source names an expected window",
  );
export const MacDisplayResolveResultSchema = z.strictObject({
  /** A Mac helper answers `mac-window`; a v12 driver behind the same bridge, its own kind. */
  target: NativeWindowTargetSchema,
  /** The helper's public id of the resolved window. */
  windowId: WindowIdSchema,
});

export const macWindowVideoParams = {
  "display.input": MacOwnerInputParamsSchema,
  "display.input-reset": MacOwnerInputResetParamsSchema,
  "display.resolve": MacDisplayResolveParamsSchema,
  "display.start": z.strictObject({
    streamId: DisplayStreamIdSchema,
    /** Desktop sends a Mac helper only `mac-window`; a v12 driver takes its own kinds. */
    target: NativeWindowTargetSchema,
    sources: DisplayDemandSchema,
    maxLongSide: DisplayMaxLongSideSchema,
    maxFps: z.number().int().min(1).max(60),
    maxBitrate: z.number().int().min(150_000).max(20_000_000).nullable().optional(),
  }),
  "display.demand": z.strictObject({
    streamId: DisplayStreamIdSchema,
    revision: z.number().int().nonnegative(),
    sources: DisplayDemandSchema,
    maxBitrate: z.number().int().min(150_000).max(20_000_000).nullable().optional(),
    warm: MacDisplayWarmSchema.optional(),
    maxLongSide: DisplayMaxLongSideSchema.optional(),
  }),
  "display.refresh": z.strictObject({ streamId: DisplayStreamIdSchema }),
  "display.stop": z.strictObject({ streamId: DisplayStreamIdSchema }),
  "display.attach": z.strictObject({ token: z.string().uuid() }),
};
export const macWindowVideoResults = {
  "display.input": DisplayInputResultSchema.omit({ type: true }),
  "display.input-reset": z.strictObject({}),
  "display.resolve": MacDisplayResolveResultSchema,
  "display.start": z.strictObject({ attachmentToken: z.string().uuid() }),
  "display.demand": z.strictObject({}),
  "display.refresh": z.strictObject({}),
  "display.stop": z.strictObject({}),
  "display.attach": z.strictObject({}),
};

export const MacWindowVideoStateSchema = z.strictObject({
  streamId: DisplayStreamIdSchema,
  state: DisplayStreamStateSchema,
  reason: DisplayStreamReasonSchema.optional(),
  generation: z.number().int().nonnegative(),
  width: z.number().int().nonnegative(),
  height: z.number().int().nonnegative(),
});
export const MacWindowVideoSourceEventSchema = z.strictObject({
  streamId: DisplayStreamIdSchema,
  source: DisplayProducerSourceSchema,
  reason: z.enum(["session-ended", "owner-ended", "owner-expired", "owner-revoked"]),
});
