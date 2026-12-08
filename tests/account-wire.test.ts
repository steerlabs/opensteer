import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  accountWire,
  accountWireBreaks,
  readers,
  servedReleases,
  type StableRelease,
} from "../scripts/account-wire.js";

const day = 86_400;
const release = (version: string, at: number): StableRelease => ({
  tag: `desktop-v${version}`,
  version,
  at: at * day,
});

describe("the releases the Account still serves", () => {
  const releases = [release("0.1.808", 0), release("0.1.850", 12), release("0.1.900", 45)];

  it("serves every Stable from servedSince on, in release order", () => {
    const { served, refusals } = servedReleases(
      [releases[2]!, releases[0]!, releases[1]!],
      "0.1.850",
    );
    expect(served.map(({ tag }) => tag)).toEqual(["desktop-v0.1.850", "desktop-v0.1.900"]);
    expect(refusals).toEqual([]);
  });

  it("refuses to cut off a release still inside its window", () => {
    const { refusals } = servedReleases(releases.slice(0, 2), "0.1.850");
    expect(refusals).toEqual([
      "servedSince 0.1.850 cuts off desktop-v0.1.808, published 12 days before desktop-v0.1.850. A release is served for 30 days; people on it would be locked out.",
    ]);
  });

  it("measures the window from the newest Stable, so it moves only when one ships", () => {
    // 0.1.850 is 33 days older than 0.1.900: it may go. Nothing here reads a clock.
    expect(servedReleases(releases, "0.1.900").refusals).toEqual([]);
    expect(servedReleases([...releases, release("0.1.910", 46)], "0.1.910").refusals).toHaveLength(
      1,
    );
  });

  it("ignores releases cut off before wire records existed", () => {
    expect(servedReleases([release("0.1.685", 0), release("0.1.808", 19)]).refusals).toEqual([]);
  });

  it("says when no Stable tag is present rather than passing", () => {
    expect(servedReleases([]).refusals).toEqual([
      "No Stable desktop-v* tag is here. Fetch tags first.",
    ]);
  });
});

describe("what a served release cannot live with", () => {
  const wire = (schemas: Record<string, z.ZodType>) => accountWire(schemas);

  it("records whole bodies, not the parts inside them", () => {
    const PartSchema = z.enum(["a", "b"]);
    const ListThingsResponseSchema = z.object({ parts: z.array(PartSchema) });
    expect(Object.keys(wire({ PartSchema, ListThingsResponseSchema }))).toEqual([
      "ListThingsResponseSchema",
    ]);
  });

  it("lets a response gain fields its readers ignore, even ones always sent", () => {
    const before = wire({ ReadThingResponseSchema: z.object({ id: z.string() }) });
    const after = wire({
      ReadThingResponseSchema: z.object({ id: z.string(), epoch: z.number(), note: z.string() }),
    });
    expect(accountWireBreaks(before, after)).toEqual([]);
  });

  it("refuses a response that drops a field, or adds one where readers refuse unknown fields", () => {
    const before = wire({
      ReadThingResponseSchema: z.object({ id: z.string(), access: z.literal("owner") }),
      ThingClaimsSchema: z.strictObject({ sub: z.string() }),
    });
    const after = wire({
      ReadThingResponseSchema: z.object({ id: z.string() }),
      ThingClaimsSchema: z.strictObject({ sub: z.string(), signedInAt: z.number().optional() }),
    });
    expect(accountWireBreaks(before, after)).toEqual([
      "ReadThingResponseSchema/properties/access was removed",
      "ThingClaimsSchema/properties/signedInAt was added where readers refuse unknown fields",
    ]);
  });

  it("refuses a response value older readers have no case for", () => {
    const before = wire({ ReadThingResponseSchema: z.object({ status: z.enum(["on", "off"]) }) });
    const after = wire({
      ReadThingResponseSchema: z.object({ status: z.enum(["on", "off", "waiting"]) }),
    });
    expect(accountWireBreaks(before, after)).toEqual([
      "ReadThingResponseSchema/properties/status/enum changed",
    ]);
  });

  it("lets a request widen, and refuses one that asks older senders for more", () => {
    const before = wire({ SendThingRequestSchema: z.strictObject({ kind: z.enum(["a"]) }) });
    expect(
      accountWireBreaks(
        before,
        wire({
          SendThingRequestSchema: z.strictObject({
            kind: z.enum(["a", "b"]),
            note: z.string().optional(),
          }),
        }),
      ),
    ).toEqual([]);
    expect(
      accountWireBreaks(
        before,
        wire({ SendThingRequestSchema: z.strictObject({ kind: z.enum(["a"]), who: z.string() }) }),
      ),
    ).toEqual(["SendThingRequestSchema/properties/who was added as required"]);
  });

  it("refuses removing a schema a served release uses", () => {
    expect(accountWireBreaks(wire({ GoneResponseSchema: z.object({}) }), {})).toEqual([
      "GoneResponseSchema was removed",
    ]);
  });

  it("reads who a schema is for from its name", () => {
    expect(readers("ListThingsResponseSchema")).toBe("peers");
    expect(readers("SendThingRequestSchema")).toBe("service");
    expect(readers("TelemetryBatchEnvelopeSchema")).toBe("service");
    expect(readers("TelemetryBatchResponseSchema")).toBe("peers");
    expect(readers("AccountHostSessionGrantClaimsSchema")).toBe("both");
  });
});
