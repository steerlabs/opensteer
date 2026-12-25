import { z } from "zod";

export const personalWebBuildId = "opensteer-personal-web-2026-08-24-v4";

// Tool arguments and results become durable Runner events. Keep one shared
// ceiling below the 480 KiB pending-event limit so IDs and event metadata
// always have explicit headroom.
export const agentToolPayloadMaxSerializedBytes = 432 * 1_024;

export const CorrelationIdSchema = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/)
  .brand<"CorrelationId">();
export const ProtocolErrorSchema = z.strictObject({
  code: z.enum(["bad_message", "conflict", "forbidden", "internal", "not_found"]),
  message: z.string().min(1).max(2_000),
  /**
   * Stable machine-readable discriminator within one `code`, matching the rpc
   * envelope's field of the same name. Only refusals a peer must tell apart
   * carry one, so that a wording change is never a behaviour change.
   */
  reason: z.string().min(1).max(120).optional(),
  retryable: z.boolean(),
  /**
   * A7: the command was refused before it was sent to the page: nothing happened. Without it, a
   * browser command's error came after it may have run (the page gone mid-command, a lost reply),
   * and its outcome is unknown; except `reason: "browser-reply-limit"`, an answer that arrived
   * over its limit: the command ran, and it fails with the answer's size, never unknown.
   */
  unsent: z.literal(true).optional(),
});
export type ProtocolError = z.infer<typeof ProtocolErrorSchema>;

const CodeFramesSchema = z.array(z.string().min(1).max(512)).max(32);
const ErrorNameSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9]{0,63}$/);

/** Where in the code an error came from, never its words: they can carry what no log may keep. */
export function errorOrigin(error: unknown): {
  readonly errorFrames: string[];
  readonly errorName: string;
} {
  const name = error instanceof Error ? error.name : "";
  return {
    errorFrames: codeFrames(error instanceof Error ? error.stack : null),
    errorName: ErrorNameSchema.safeParse(name).success ? name : "Error",
  };
}

/** A stack's lines only. */
export function codeFrames(stack: string | null | undefined): string[] {
  return (stack ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("at "))
    .slice(0, 32)
    .map((line) => line.slice(0, 512));
}

/** All a client may record of a realtime frame it dropped its connection over: never its contents. */
export const RealtimeFrameDiagnosticSchema = z.strictObject({
  apiEpoch: z.number().int().positive(),
  bytes: z.number().int().nonnegative(),
  /** `apply`: the frame read well, and this app failed on it at `errorFrames`. */
  category: z.enum(["frame", "json", "schema", "apply"]),
  envelopeType: z.string().min(1).max(120),
  errorFrames: CodeFramesSchema.optional(),
  errorName: ErrorNameSchema.optional(),
  event: z.enum(["host.realtime.frame-ignored", "host.realtime.frame-rejected"]),
  issuePaths: z.array(z.string().min(1).max(1_024)).max(8),
});
export type RealtimeFrameDiagnostic = z.infer<typeof RealtimeFrameDiagnosticSchema>;

/** All a page may record of what took it down: where in the code, never the error's words. */
export const RendererFailureDiagnosticSchema = z.strictObject({
  componentFrames: CodeFramesSchema,
  errorFrames: CodeFramesSchema,
  errorName: ErrorNameSchema,
});
export type RendererFailureDiagnostic = z.infer<typeof RendererFailureDiagnosticSchema>;

export function parseJsonFrame(schema: z.ZodType, frame: string | Uint8Array): unknown {
  let value: unknown;
  try {
    value = JSON.parse(typeof frame === "string" ? frame : new TextDecoder().decode(frame));
  } catch (error) {
    throw new Error("Protocol frame is not valid JSON", { cause: error });
  }
  return schema.parse(value);
}

export function serializeJsonFrame(value: unknown): string {
  return JSON.stringify(value);
}
