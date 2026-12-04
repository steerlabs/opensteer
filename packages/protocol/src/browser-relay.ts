import {
  StandardCdpAttemptReconciliationSchema,
  StandardCdpChunkSchema,
  StandardCdpLeaseEvidenceSchema,
  StandardCdpLeaseReconciliationSchema,
  StandardCdpModeSchema,
} from "./standard-cdp.js";
import { encodeFrameEnvelope, decodeFrameEnvelope } from "@opensteer/browser-core/bytes";
import { IsoDateTimeSchema } from "@opensteer/core";
import { z } from "zod";
import {
  BrowserAttachPublicKeysSchema,
  BrowserBinaryFrameHeaderSchema,
  BrowserClientMessageSchema,
  BrowserEngineSchema,
  BrowserRuntimeServerMessageSchema,
  HeldLocalProfileSchema,
  InitialPageReadySchema,
  LocalProfileBindingSchema,
} from "./browser.js";
import { ProtocolErrorSchema } from "./common.js";
import {
  RunnerAuxiliaryChallengeSchema,
  RunnerAuxiliaryFrameFenceSchema,
  RunnerAuxiliaryHeartbeatSchema,
  RunnerAuxiliaryLeaseRenewedSchema,
  RunnerAuxiliaryRejectedSchema,
  RunnerAuxiliaryRequestIdSchema,
  RunnerAuxiliaryWelcomeSchema,
  type RunnerAuxiliaryFrameFence,
} from "./runner-auxiliary.js";

const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";

export const BrowserChannelIdSchema = z
  .string()
  .regex(new RegExp(`^bch_${uuid}$`, "i"))
  .brand<"BrowserChannelId">();
export type BrowserChannelId = z.infer<typeof BrowserChannelIdSchema>;

export const mediaUplinkTicketTtlMs = 60_000;

export const MediaUplinkTicketClaimsSchema = z.strictObject({
  ...RunnerAuxiliaryFrameFenceSchema.shape,
  audience: z.literal("opensteer-media-uplink"),
  type: z.literal("opensteer.media.uplink-ticket"),
  issuedAt: IsoDateTimeSchema,
  expiresAt: IsoDateTimeSchema,
  nonce: z.string().min(16).max(128),
});
export type MediaUplinkTicketClaims = z.infer<typeof MediaUplinkTicketClaimsSchema>;

export const BrowserCapabilityLeaseIdSchema = z
  .string()
  .regex(new RegExp(`^bcl_${uuid}$`, "i"))
  .brand<"BrowserCapabilityLeaseId">();
export type BrowserCapabilityLeaseId = z.infer<typeof BrowserCapabilityLeaseIdSchema>;

/**
 * A time-bounded permission to serve browser sessions on one runtime. It is
 * separate from the stream lease: losing the grant stops new sessions without
 * tearing the module's transport down.
 */
export const BrowserCapabilityLeaseSchema = z.strictObject({
  capabilityGeneration: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  capabilityLeaseId: BrowserCapabilityLeaseIdSchema,
  expiresAt: IsoDateTimeSchema,
  runtimeId: z.string().min(1).max(255),
});
export type BrowserCapabilityLease = z.infer<typeof BrowserCapabilityLeaseSchema>;

export const BrowserCapabilityReferenceSchema = BrowserCapabilityLeaseSchema.pick({
  capabilityGeneration: true,
  capabilityLeaseId: true,
  runtimeId: true,
});
export type BrowserCapabilityReference = z.infer<typeof BrowserCapabilityReferenceSchema>;

export const BrowserRuntimeHealthSchema = z.strictObject({
  checkedAt: IsoDateTimeSchema,
  detail: z.string().max(1_000).nullable(),
  runtimeId: z.string().min(1).max(255),
  sessionId: z.string().max(255).nullable(),
  state: z.enum(["closed", "closing", "idle", "ready", "starting", "unavailable"]),
});
export type BrowserRuntimeHealth = z.infer<typeof BrowserRuntimeHealthSchema>;

const relayEventBase = { ...RunnerAuxiliaryFrameFenceSchema.shape } as const;
const relayRequestBase = {
  ...relayEventBase,
  requestId: RunnerAuxiliaryRequestIdSchema,
} as const;

export interface BrowserRelayNegotiation {
  readonly wireVersion?: 1;
}

export const LocalProfileInventorySchema = z.strictObject({
  ...relayEventBase,
  module: z.literal("browser"),
  type: z.literal("browser.profile.inventory"),
  storageInstanceId: z.uuid(),
  engine: BrowserEngineSchema,
  profiles: z.array(HeldLocalProfileSchema).max(128),
  complete: z.boolean(),
});
export type LocalProfileInventory = z.infer<typeof LocalProfileInventorySchema>;

export const DeleteLocalProfileSchema = z.strictObject({
  ...relayRequestBase,
  module: z.literal("browser"),
  capability: BrowserCapabilityReferenceSchema,
  type: z.literal("browser.profile.delete"),
  binding: LocalProfileBindingSchema,
  deletionId: z.uuid(),
});
export type DeleteLocalProfile = z.infer<typeof DeleteLocalProfileSchema>;

export const LocalProfileDeletionResultSchema = DeleteLocalProfileSchema.extend({
  type: z.literal("browser.profile.delete.result"),
  state: z.enum(["pending-restart", "deleted"]),
});
export type LocalProfileDeletionResult = z.infer<typeof LocalProfileDeletionResultSchema>;

const HostToBrowserRelayWireSchema = z.discriminatedUnion("type", [
  DeleteLocalProfileSchema,
  RunnerAuxiliaryChallengeSchema,
  RunnerAuxiliaryWelcomeSchema,
  RunnerAuxiliaryRejectedSchema,
  RunnerAuxiliaryLeaseRenewedSchema,
  z.strictObject({
    ...relayRequestBase,
    lease: BrowserCapabilityLeaseSchema,
    type: z.literal("capability.grant"),
  }),
  z.strictObject({
    ...relayRequestBase,
    capability: BrowserCapabilityReferenceSchema,
    type: z.literal("capability.revoke"),
  }),
  z.strictObject({ ...relayRequestBase, type: z.literal("browser.health.request") }),
  z.strictObject({
    ...relayRequestBase,
    type: z.literal("browser.standard-cdp.reconcile"),
    lease: StandardCdpLeaseReconciliationSchema.optional(),
    attempt: StandardCdpAttemptReconciliationSchema.optional(),
  }),
  z.strictObject({
    ...relayRequestBase,
    attachTicket: z
      .string()
      .max(16_384)
      .regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/),
    capability: BrowserCapabilityReferenceSchema,
    channelId: BrowserChannelIdSchema,
    standardCdp: z.literal(1).optional(),
    type: z.literal("browser.attach"),
  }),
  z.strictObject({
    ...relayRequestBase,
    capability: BrowserCapabilityReferenceSchema,
    channelId: BrowserChannelIdSchema,
    type: z.literal("browser.close"),
  }),
  z.strictObject({
    ...relayEventBase,
    capability: BrowserCapabilityReferenceSchema,
    channelId: BrowserChannelIdSchema,
    message: z.union([BrowserClientMessageSchema, StandardCdpChunkSchema]),
    type: z.literal("browser.client-message"),
  }),
  /** Host → Runner: single-use ticket to open the persistent `/internal/v1/media` binary uplink. */
  z.strictObject({
    ...relayEventBase,
    ticket: z
      .string()
      .max(16_384)
      .regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/),
    type: z.literal("browser.media.uplink"),
  }),
]);
export function createHostToBrowserRelayMessageSchema(_negotiation: BrowserRelayNegotiation = {}) {
  return HostToBrowserRelayWireSchema;
}
export const HostToBrowserRelayMessageSchema = createHostToBrowserRelayMessageSchema();
export type HostToBrowserRelayMessage = z.infer<typeof HostToBrowserRelayMessageSchema>;

/** Everything a routing call may send, which excludes the handshake itself. */
export type RoutedHostToBrowserRelayMessage = Extract<
  HostToBrowserRelayMessage,
  { readonly auxiliaryStreamId: unknown }
>;

const BrowserRelayToHostWireSchema = z.discriminatedUnion("type", [
  z.strictObject({
    ...relayRequestBase,
    ...StandardCdpLeaseEvidenceSchema.shape,
    type: z.literal("browser.standard-cdp.reconciled"),
  }),
  LocalProfileInventorySchema,
  LocalProfileDeletionResultSchema,
  RunnerAuxiliaryHeartbeatSchema,
  z.strictObject({
    ...relayRequestBase,
    browserRuntime: BrowserRuntimeHealthSchema.nullable(),
    type: z.literal("browser.health"),
  }),
  z.strictObject({
    ...relayRequestBase,
    capability: BrowserCapabilityReferenceSchema,
    type: z.literal("capability.accepted"),
  }),
  z.strictObject({
    ...relayRequestBase,
    capability: BrowserCapabilityReferenceSchema,
    type: z.literal("capability.revoked"),
  }),
  z.strictObject({
    ...relayRequestBase,
    capability: BrowserCapabilityReferenceSchema,
    channelId: BrowserChannelIdSchema,
    type: z.literal("browser.attached"),
    standardCdpMode: StandardCdpModeSchema.optional(),
    initialPage: InitialPageReadySchema.optional(),
  }),
  z.strictObject({
    ...relayEventBase,
    capability: BrowserCapabilityReferenceSchema,
    channelId: BrowserChannelIdSchema,
    message: z.union([BrowserRuntimeServerMessageSchema, StandardCdpChunkSchema]),
    type: z.literal("browser.server-message"),
  }),
  z.strictObject({
    ...relayEventBase,
    capability: BrowserCapabilityReferenceSchema,
    channelId: BrowserChannelIdSchema,
    code: z.number().int().min(1_000).max(4_999),
    reason: z.string().max(1_000),
    requestId: RunnerAuxiliaryRequestIdSchema.optional(),
    type: z.literal("browser.closed"),
  }),
  z.strictObject({
    ...relayEventBase,
    capability: BrowserCapabilityReferenceSchema,
    channelId: BrowserChannelIdSchema,
    error: ProtocolErrorSchema,
    type: z.literal("browser.channel-error"),
  }),
  z.strictObject({
    ...relayRequestBase,
    channelId: BrowserChannelIdSchema.nullable(),
    error: ProtocolErrorSchema,
    type: z.literal("browser.command-error"),
  }),
  /** Runner → Host: request a fresh single-use `/internal/v1/media` uplink ticket after reconnect. */
  z.strictObject({
    ...relayEventBase,
    type: z.literal("browser.media.uplink.request"),
  }),
]);
export function createBrowserRelayToHostMessageSchema(_negotiation: BrowserRelayNegotiation = {}) {
  return BrowserRelayToHostWireSchema;
}
export const BrowserRelayToHostMessageSchema = createBrowserRelayToHostMessageSchema();
export type BrowserRelayToHostMessage = z.infer<typeof BrowserRelayToHostMessageSchema>;

export const BrowserRelayFrameHeaderSchema = z.strictObject({
  ...relayEventBase,
  capability: BrowserCapabilityReferenceSchema,
  channelId: BrowserChannelIdSchema,
  sequence: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  type: z.literal("browser.frame"),
});
export type BrowserRelayFrameHeader = z.infer<typeof BrowserRelayFrameHeaderSchema>;

export { BrowserAttachPublicKeysSchema };

const maxHeaderBytes = 16 * 1_024;
export const maxRelayedBrowserFrameBytes = 8 * 1_024 * 1_024;
export const maxBrowserRelayEnvelopeBytes = maxRelayedBrowserFrameBytes + maxHeaderBytes + 4;

export class BrowserRelayFrameError extends Error {
  constructor(message: string, options: { readonly cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "BrowserRelayFrameError";
  }
}

export function encodeBrowserRelayFrameBytes(
  header: BrowserRelayFrameHeader,
  frame: Uint8Array,
): Uint8Array {
  validateBrowserRuntimeFrameBytes(frame);
  const output = encodeFrameEnvelope(BrowserRelayFrameHeaderSchema.parse(header), frame);
  if (output.byteLength - frame.byteLength - 4 > maxHeaderBytes) throw invalidFrame();
  return output;
}

export function decodeBrowserRelayFrameBytes(value: Uint8Array): {
  readonly frame: Uint8Array;
  readonly header: BrowserRelayFrameHeader;
} {
  if (value.byteLength > maxBrowserRelayEnvelopeBytes) throw invalidFrame();
  try {
    const split = decodeFrameEnvelope(value);
    const header = BrowserRelayFrameHeaderSchema.parse(split.header);
    validateBrowserRuntimeFrameBytes(split.payload);
    return { frame: split.payload, header };
  } catch (error) {
    throw invalidFrame(error);
  }
}

export function validateBrowserRuntimeFrameBytes(value: Uint8Array): void {
  if (value.byteLength > maxRelayedBrowserFrameBytes) throw invalidFrame();
  try {
    const split = decodeFrameEnvelope(value);
    BrowserBinaryFrameHeaderSchema.parse(split.header);
  } catch (error) {
    throw invalidFrame(error);
  }
}

export function encodeBrowserRelayFrame(header: BrowserRelayFrameHeader, frame: Buffer): Buffer {
  const encoded = encodeBrowserRelayFrameBytes(header, frame);
  return Buffer.from(encoded.buffer, encoded.byteOffset, encoded.byteLength);
}
export function decodeBrowserRelayFrame(value: Buffer): {
  readonly frame: Buffer;
  readonly header: BrowserRelayFrameHeader;
} {
  const decoded = decodeBrowserRelayFrameBytes(value);
  return {
    frame: Buffer.from(decoded.frame.buffer, decoded.frame.byteOffset, decoded.frame.byteLength),
    header: decoded.header,
  };
}
export function validateBrowserRuntimeFrame(value: Buffer): void {
  validateBrowserRuntimeFrameBytes(value);
}

export function sameBrowserCapability(
  left: BrowserCapabilityReference,
  right: BrowserCapabilityReference,
): boolean {
  return (
    left.capabilityLeaseId === right.capabilityLeaseId &&
    left.capabilityGeneration === right.capabilityGeneration &&
    left.runtimeId === right.runtimeId
  );
}

export function browserRelayFrameFence(header: BrowserRelayFrameHeader): RunnerAuxiliaryFrameFence {
  return {
    auxiliaryStreamId: header.auxiliaryStreamId,
    bootId: header.bootId,
    connectionGeneration: header.connectionGeneration,
    connectionId: header.connectionId,
    connectionLeaseId: header.connectionLeaseId,
    module: header.module,
    runnerId: header.runnerId,
  };
}

function invalidFrame(cause?: unknown): BrowserRelayFrameError {
  return new BrowserRelayFrameError("The relayed browser frame is invalid.", { cause });
}
