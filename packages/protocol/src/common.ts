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

/** A place in one of our own bundles: the file Vite built, named with its hash, its line and column. */
const bundlePlace = /^[\w.-]{1,64}-[\w-]{8}\.js:\d{1,7}:\d{1,7}$/;
const CodeFramesSchema = z.array(z.string().regex(bundlePlace)).max(32);
const ErrorNameSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9]{0,63}$/);

/** Where in our code an error came from, never its words: they can carry what no log may keep. */
export function errorOrigin(error: unknown): {
  readonly errorFrames: string[];
  readonly errorName: string;
} {
  if (!(error instanceof Error)) return { errorFrames: [], errorName: "Error" };
  const stack = typeof error.stack === "string" ? error.stack : "";
  // The name and the words stand before the stack, and a line of the words can look just like it.
  // Only what follows exactly these words is the stack; where they differ, nothing is.
  const name = /^[A-Za-z0-9]*/.exec(stack)![0];
  const words = error.message === "" ? "\n" : `: ${error.message}\n`;
  return {
    errorFrames: stack.startsWith(words, name.length)
      ? codeFrames(stack.slice(name.length + words.length))
      : [],
    errorName: ErrorNameSchema.safeParse(error.name).success ? error.name : "Error",
  };
}

/** The places in our own bundles that a stack names. Every other part of it is left out. */
export function codeFrames(stack: string | null | undefined): string[] {
  return (stack ?? "")
    .split("\n")
    .flatMap((line) => {
      const place = /^ {4}at (?:async |.* \()?\w+:\/\/[^\s()]+\/assets\/([^\s()/]+)\)?$/.exec(
        line,
      )?.[1];
      return place !== undefined && bundlePlace.test(place) ? [place] : [];
    })
    .slice(0, 32);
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
