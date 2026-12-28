import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  accountWire,
  accountWireBreaks,
  cutOffRefusals,
  homeWireBreaks,
  readers,
  servedReleases,
} from "../scripts/account-wire.js";

const day = 86_400_000;
const tags = ["desktop-v0.1.900", "desktop-v0.1.685", "desktop-v0.1.808", "v0.1.950-insider"];

describe("the releases the Account still serves", () => {
  it("serves every Stable from servedSince on, oldest first", () => {
    expect(servedReleases(tags, "0.1.808")).toEqual(["desktop-v0.1.808", "desktop-v0.1.900"]);
  });

  const refusals = (since: string, publishedDaysAgo: number) =>
    cutOffRefusals({
      since,
      tags,
      published: () => 100 * day,
      now: (100 + publishedDaysAgo) * day,
    });

  it("lets servedSince move to a release that has been out for the whole window", () => {
    expect(refusals("0.1.900", 30)).toEqual([]);
  });

  it("refuses to cut older releases off before people had the window to update", () => {
    expect(refusals("0.1.900", 29)).toEqual([
      "servedSince 0.1.900 cuts off every older release, but desktop-v0.1.900 was published 29 days ago. People get 30 days to update before the release they are on stops being served.",
    ]);
  });

  it("starts from the first recorded release without asking when it was published", () => {
    const published = vi.fn(() => 0);
    expect(cutOffRefusals({ since: "0.1.808", tags, published, now: 0 })).toEqual([]);
    expect(published).not.toHaveBeenCalled();
  });

  it("refuses a servedSince that names no Stable release", () => {
    expect(refusals("0.1.950", 400)).toEqual([
      "servedSince 0.1.950 is not a Stable release: no desktop-v0.1.950 tag is here. Fetch tags if it exists.",
    ]);
  });

  it("refuses rather than guesses when the published date cannot be read", () => {
    const published = () => {
      throw new Error("gh: not signed in");
    };
    expect(cutOffRefusals({ since: "0.1.900", tags, published, now: 0 })).toEqual([
      "Cannot tell when desktop-v0.1.900 was published: gh: not signed in",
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

  it("checks every branch of a union, even ones no literal tells apart", () => {
    const begin = z.strictObject({ operation: z.enum(["begin", "resume"]), revision: z.number() });
    const finish = z.strictObject({ operation: z.enum(["finish", "abandon"]) });
    const before = wire({
      SendThingRequestSchema: z.discriminatedUnion("operation", [begin, finish]),
    });
    expect(accountWireBreaks(before, before)).toEqual([]);
    expect(
      accountWireBreaks(
        before,
        wire({
          SendThingRequestSchema: z.discriminatedUnion("operation", [
            begin,
            finish.extend({ token: z.string() }),
          ]),
        }),
      ),
    ).toEqual(["SendThingRequestSchema/oneOf[object]/properties/token was added as required"]);
    // Order is not part of the wire.
    expect(
      accountWireBreaks(
        before,
        wire({ SendThingRequestSchema: z.discriminatedUnion("operation", [finish, begin]) }),
      ),
    ).toEqual([]);
  });

  it("checks optional literals without changing which branch they belong to", () => {
    const email = z.object({ kind: z.literal("email"), id: z.string() });
    const sms = z.object({ kind: z.literal("sms") });
    const response = (entry: z.ZodType) => wire({ ReadThingResponseSchema: z.union([entry, sms]) });
    const old = response(email);
    const added = response(email.extend({ verified: z.literal(true).optional() }));
    expect(accountWireBreaks(old, added)).toEqual([]);
    const changed = response(email.extend({ verified: z.literal(false).optional() }));
    expect(accountWireBreaks(added, changed)).toEqual([
      "ReadThingResponseSchema/anyOf[kind=email]/properties/verified/const changed",
    ]);
    expect(accountWireBreaks(response(email.strict()), added)).not.toEqual([]);
    expect(accountWireBreaks(old, response(email.omit({ id: true })))).not.toEqual([]);
  });

  it("lets what only the provisioner and a first boot exchange change with the service", () => {
    const strict = wire({ CloudComputerLeaseSchema: z.strictObject({ holder: z.uuid() }) });
    expect(accountWireBreaks(strict, {})).toEqual([]);
    // A running Home goes on asking for its release feed, whatever release it is.
    const feed = wire({ CloudComputerReleaseFeedResponseSchema: z.object({ url: z.url() }) });
    expect(accountWireBreaks(feed, {})).toEqual([
      "CloudComputerReleaseFeedResponseSchema was removed",
    ]);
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

describe("what every Home sends by itself", () => {
  const lease = z.strictObject({
    epoch: z.number(),
    mainComputer: z.strictObject({ kind: z.string() }),
  });
  const against = (now: z.ZodType) =>
    homeWireBreaks(
      accountWire({ HostLeaseRequestSchema: lease }),
      accountWire({ HostLeaseRequestSchema: now }),
    );
  const refuses = (field: string) => [
    `HostLeaseRequestSchema/properties/${field} was added where readers refuse unknown fields`,
  ];

  it("refuses a new field, even an optional one or one inside, that an earlier Account refuses", () => {
    expect(against(lease)).toEqual([]);
    expect(against(lease.extend({ offers: z.literal(true).optional() }))).toEqual(
      refuses("offers"),
    );
    const mainComputer = z.strictObject({ kind: z.string(), model: z.string().optional() });
    expect(against(lease.extend({ mainComputer }))).toEqual(
      refuses("mainComputer/properties/model"),
    );
  });

  it("allows only the optional access publication when the Account rolls back", () => {
    const original = ["request-opened", "device-connected"] as const;
    const added = [...original, "agent-access"] as const;
    const before = z.strictObject({ kind: z.enum(original) });
    const after = z.strictObject({ kind: z.enum(added), agentConnectionId: z.string().optional() });
    const check = (schema: z.ZodType) =>
      homeWireBreaks(
        accountWire({ HostNotificationPublicationSchema: before }),
        accountWire({ HostNotificationPublicationSchema: schema }),
      );
    expect(check(after)).toEqual([]);
    expect(check(after.extend({ kind: z.enum([...added, "another"]) }))).not.toEqual([]);
    expect(check(after.extend({ extra: z.string().optional() }))).not.toEqual([]);
    expect(check(after.required())).not.toEqual([]);
  });

  it("lets a Cloud Computer's Home say when its work may start", () => {
    expect(against(lease.extend({ workReady: z.literal(true).optional() }))).toEqual([]);
  });
});
