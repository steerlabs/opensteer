// Internal Home, Runner and Account messages. Keep these on the browser-exit subpath,
// separate from the root schemas served to installed Account clients.
import { DeviceIdSchema } from "@opensteer/core";
import { z } from "zod";

/**
 * "1" beside a Home's `placement` request: this Home keeps a list of cloud browsers. Any other keeps
 * one, and puts away the profile and the tabs of every browser it is not told of, so the Account
 * names it the main one only. Not in the body, where an earlier Account would refuse the request.
 * A list in the answer (`browsers`, the main one first) says that this Account keeps one too.
 */
export const homeKeepsBrowsersHeader = "x-opensteer-keeps-browsers";

/** What the Account calls a computer's main browser until the person gives it a name. */
export const mainBrowserName = "Personal";

/**
 * How the Account begins the ID of every cloud browser it makes beside a computer's main one, and
 * never a main one's. The Home names the pages of such a browser so that apps up to 0.2.97 do not
 * take them for the main browser's (`hostedTabId` in @opensteer/protocol).
 */
export const furtherBrowserMark = "x-";

export const ExitRevision = z.int().nonnegative();
export const ExitKey = z.string().regex(/^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/u);
export const BrowserExitSettingSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("proxy"), source: z.literal("managed") }),
  z.strictObject({
    kind: z.literal("device"),
    deviceId: DeviceIdSchema,
    revision: ExitRevision.positive(),
  }),
]);
export type BrowserExitSetting = z.infer<typeof BrowserExitSettingSchema>;
export const ExitDeviceSchema = z.object({
  deviceId: DeviceIdSchema,
  revision: ExitRevision,
  enabled: z.boolean(),
  enrolling: z.literal(true).optional(),
  online: z.boolean(),
  up: z.boolean(),
});
const BrowserExitSettingViewSchema = z.discriminatedUnion("kind", [
  BrowserExitSettingSchema.options[0].strip(),
  BrowserExitSettingSchema.options[1].strip(),
]);
export const BrowserExitViewSchema = z.object({
  browserId: z.string().min(1),
  version: ExitRevision,
  appliedVersion: ExitRevision.nullable(),
  // Local intent and write acknowledgement are independent of the live run.
  acknowledgedVersion: ExitRevision.nullable().optional(),
  restartRequired: z.literal(true).optional(),
  switching: z.boolean().optional(),
  conflict: z.literal(true).optional(),
  observation: z
    .object({
      intended: BrowserExitSettingViewSchema.nullable(),
      version: ExitRevision,
      applied: BrowserExitSettingViewSchema.nullable(),
      generation: z.string().nullable(),
      unconfirmed: z.boolean(),
      verified: z.boolean(),
      expiresAt: z.int().nonnegative().nullable(),
      removed: z.boolean(),
    })
    .optional(),
  selected: BrowserExitSettingViewSchema,
  mutable: z.boolean(),
  devices: z.array(ExitDeviceSchema),
  health: z.enum(["managed", "waiting", "asleep", "offline", "approval", "carrying"]),
});
export type BrowserExitView = z.infer<typeof BrowserExitViewSchema>;

/** Re-evaluate the signed observation even when the next poll or connection stalls. */
export function currentBrowserExit(view: BrowserExitView, now: number): BrowserExitView {
  const proof = view.observation;
  const verified =
    !!proof?.verified &&
    !!proof.expiresAt &&
    proof.expiresAt > now &&
    proof.expiresAt <= now + 90_000;
  const device = view.selected;
  const matches = (choice: BrowserExitSetting | null) =>
    device.kind === "device" &&
    choice?.kind === "device" &&
    device.deviceId === choice.deviceId &&
    device.revision === choice.revision;
  const stale =
    view.health === "carrying" &&
    (!verified ||
      !proof?.generation ||
      proof.unconfirmed ||
      proof.removed ||
      view.switching ||
      view.conflict ||
      proof.version !== view.appliedVersion ||
      !matches(proof.intended) ||
      !matches(proof.applied));
  if (!stale && (!proof?.verified || verified)) return view;
  return {
    ...view,
    ...(stale ? { health: "waiting" } : {}),
    ...(proof ? { observation: { ...proof, verified } } : {}),
  };
}

// This type is confined to the authenticated control path, never personal resources.
const endpoint = z.string().min(1).max(512);
export const BrowserExitTargetSchema = z.discriminatedUnion("active", [
  z.object({ active: z.literal(false) }),
  z.object({
    active: z.literal(true),
    browserId: z.string().min(1),
    host: endpoint,
    slot: z.int().positive(),
    peerPublicKey: ExitKey,
    peerEndpoint: endpoint,
    relayUdpAddr: endpoint.nullable(),
    relayTcpAddr: endpoint.nullable(),
    relayToken: endpoint.nullable(),
  }),
]);
export type BrowserExitTarget = z.infer<typeof BrowserExitTargetSchema>;
const browserId = z.string().min(1).max(128);
const device = { browserId, deviceId: DeviceIdSchema };
export const BrowserExitAction = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("exit/read"), browserId }),
  z.strictObject({
    type: z.literal("exit/set"),
    browserId,
    expectedVersion: ExitRevision,
    applyNow: z.literal(true).optional(),
    setting: BrowserExitSettingSchema,
  }),
  z.strictObject({
    type: z.literal("device"),
    ...device,
    expectedRevision: ExitRevision,
    publicKey: ExitKey,
  }),
  z.strictObject({ type: z.literal("device/remove"), ...device, expectedRevision: ExitRevision }),
  z.strictObject({
    type: z.literal("device/beat"),
    ...device,
    revision: ExitRevision,
    up: z.boolean(),
  }),
]);
