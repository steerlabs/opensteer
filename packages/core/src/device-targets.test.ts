import { expect, it } from "vitest";
import { createId } from "./ids.js";
import { RequestPayloadSchema, RequestViewSchema } from "./requests.js";
import { PhoneContentPartSchema } from "./models.js";
import { PlaceIdentitySchema } from "./places.js";

it("reads a Request of a kind no longer asked by its kind alone, whatever its payload held", () => {
  const request = {
    id: createId("request"),
    status: "pending",
    callId: "earlier-call",
    mode: "durable",
    originatingRunId: createId("run"),
    originatingOccurrenceId: null,
    originatingThreadId: createId("thread"),
    requestedBy: createId("user"),
    createdAt: "2026-08-22T12:00:00.000Z",
    requiredActor: "requester",
    cancellationReason: null,
    resolvedAt: null,
    resolvedBy: null,
    response: null,
    presentation: {
      kind: "choice",
      title: "Read phone",
      options: [{ hint: "allow-once", id: "allow", label: "Allow once" }],
    },
  };
  for (const [kind, held] of [
    ["computer.app.access", { runnerId: createId("runner"), definitionId: "android-phone" }],
    ["integration.access", { installationId: null, manifest: { kind: "catalog" } }],
    ["device.access", { machineId: createId("runner"), access: "files" }],
  ] as const) {
    const parsed = RequestViewSchema.parse({ ...request, kind, payload: { kind, ...held } });
    expect(parsed).toMatchObject({ kind, presentation: { title: "Read phone" } });
    expect(parsed.payload).toEqual({ kind });
    expect(RequestPayloadSchema.parse({ kind, ...held })).toEqual({ kind });
  }
});
it("reads old and new Device targets", () => {
  for (const id of [createId("runner"), createId("device")]) {
    expect(
      PhoneContentPartSchema.parse({ type: "phone", machineId: id, name: "Phone", display: "main" })
        .machineId,
    ).toBe(id);
    expect(
      PlaceIdentitySchema.parse({ kind: "phone", machineId: id, display: "main" }),
    ).toMatchObject({ machineId: id });
  }
});
