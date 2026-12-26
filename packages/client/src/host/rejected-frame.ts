import {
  errorOrigin,
  isRealtimeWireField,
  realtimeEnvelopeTypes,
  type RealtimeFrameDiagnostic,
} from "@opensteer/protocol";
import { scopedPersonalApiVersion } from "@opensteer/protocol/personal-sync";
import { z } from "zod";

/**
 * What a log may keep of a frame this app dropped its connection over: its kind, and either which
 * of the wire's own fields did not read or where in this app applying it failed. The frame's
 * contents and the error's words stay out.
 */
export function rejectedFrame(
  frame: { readonly bytes: number; readonly message?: unknown },
  failure: "frame" | "json" | { readonly error: unknown },
): RealtimeFrameDiagnostic {
  const type =
    typeof frame.message === "object" && frame.message !== null && "type" in frame.message
      ? frame.message.type
      : undefined;
  const base = {
    apiEpoch: scopedPersonalApiVersion,
    bytes: frame.bytes,
    envelopeType: typeof type === "string" && realtimeEnvelopeTypes.has(type) ? type : "unknown",
    event: "host.realtime.frame-rejected" as const,
    issuePaths: [],
  };
  if (typeof failure === "string") return { ...base, category: failure };
  if (!(failure.error instanceof z.ZodError))
    return { ...base, category: "apply", ...errorOrigin(failure.error) };
  return {
    ...base,
    category: "schema",
    issuePaths: [
      ...new Set(
        failure.error.issues.slice(0, 8).map(({ path }) =>
          path.length === 0
            ? "$"
            : path
                .slice(0, 12)
                .map((part) =>
                  typeof part === "number"
                    ? "[]"
                    : typeof part === "string" && isRealtimeWireField(part)
                      ? part
                      : "*",
                )
                .join("."),
        ),
      ),
    ],
  };
}
