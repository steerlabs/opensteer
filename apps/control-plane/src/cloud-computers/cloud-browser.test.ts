import { HostedUpdateReplySchema } from "@opensteer/protocol/browser";
import { expect, it } from "vitest";
import { z } from "zod";
import fixture from "../../../../packages/control-plane-protocol/fixtures/cloud-browser/controller.json" with { type: "json" };
import door from "../../../../packages/control-plane-protocol/fixtures/cloud-browser/door.json" with { type: "json" };
import { browserExit, controllerBodies, type ControllerRequest } from "./cloud-browser.js";

// Strict here so new wire fields get reviewed. Live replies cross the port as unknown.
const waiting = z.strictObject({ waiting: z.string() });
const closed = z.strictObject({ closed: z.literal(true) });
const issued = z.union([
  z.strictObject({ url: z.url(), bound: z.literal(true).optional() }),
  waiting,
  closed,
]);
// With a reason: its Account stopped the browser for good. Without: this one sign-in was ended.
const stopped = z.strictObject({
  stopped: z.literal(true),
  reason: z.literal("stopped").optional(),
});
const took = z.int().nonnegative().nullable();
const version = z.int().nonnegative();
const selection = { exit: browserExit.nullable() };
const selected = { exit: browserExit, applies: z.literal("next-start") };
const target = z.discriminatedUnion("active", [
  z.strictObject({ active: z.literal(false) }),
  z.strictObject({
    active: z.literal(true),
    browserId: z.string(),
    host: z.string(),
    slot: z.int(),
    peerPublicKey: z.string(),
    peerEndpoint: z.string(),
    relayUdpAddr: z.string().nullable(),
    relayTcpAddr: z.string().nullable(),
    relayToken: z.string(),
  }),
]);

const replies = {
  "/first": {
    200: z.union([issued, z.strictObject({ provisioned: z.literal(true) })]),
    409: z.union([stopped, z.strictObject({ conflict: z.literal(true) })]),
  },
  "/open": {
    200: z.union([
      issued,
      z.strictObject({ asleep: z.literal(true) }),
      z.strictObject({ update: HostedUpdateReplySchema }),
    ]),
    409: stopped,
  },
  "/agent": { 200: issued, 409: stopped },
  "/end": {
    200: z.strictObject({ ended: z.literal(true) }),
    503: z.strictObject({ error: z.literal("unavailable") }),
  },
  "/stop": {
    200: z.union([
      z.strictObject({ stopped: z.literal(true), sessionsEndedMs: took, handedBackMs: took }),
      z.strictObject({ stopped: z.literal(false) }),
      closed,
    ]),
    409: z.strictObject({ conflict: z.literal(true) }),
  },
  "/close": {
    200: z.union([waiting, z.strictObject({ closed: z.literal(true), ms: z.int().nonnegative() })]),
  },
  "/device": { 200: z.strictObject({ device: z.string() }) },
  "/device/remove": { 200: z.strictObject({ removed: z.literal(true) }) },
  "/device/beat": { 200: z.strictObject({ target }) },
  "/endpoint/read": {
    200: z.strictObject({
      endpoint: z
        .strictObject({ requiresCleartextAuth: z.boolean(), allowCleartextAuth: z.boolean() })
        .nullable(),
    }),
  },
  "/exit": {
    200: z.strictObject({ ...selected, version }),
    409: z.strictObject({ error: z.enum(["browser is held", "exit version changed"]) }),
  },
  "/exit/read": {
    200: z.strictObject({
      ...selection,
      version,
      applied: browserExit.nullable(),
      appliedVersion: version.nullable(),
      generation: z.string().nullable(),
      switching: z.boolean(),
      waiting: z.string().nullable(),
      unconfirmed: z.boolean(),
      verified: z.boolean(),
      expiresAt: z.int().nullable(),
    }),
  },
} satisfies Record<ControllerRequest["path"], Record<number, z.ZodType>>;

const answers: Record<string, Record<number, z.ZodType>> = replies;
const requests: Record<string, z.ZodObject> = controllerBodies;
it("uses the v1 controller protocol", () => {
  expect(fixture).toMatchObject({ v: 1, method: "POST" });
  expect(fixture.examples.length).toBeGreaterThan(0);
});

for (const [index, { path, body, status, answer }] of fixture.examples.entries()) {
  it(`controller #${index + 1} ${path} (${status})`, () => {
    const schema = requests[path]!;
    // Dispatch numbers a plan before sending it, so the schema leaves the order optional.
    const request =
      "order" in schema.shape
        ? schema.refine((row) => Object.hasOwn(row, "order"), "Missing order")
        : schema;
    if (status === 400) {
      expect(request.safeParse(body).success).toBe(false);
      expect(answer).toStrictEqual({ error: "bad request" });
      return;
    }
    request.parse(body);
    answers[path]![status]!.parse(answer);
  });
}

it("limits the everyone scope to /end and network hints to /device/beat", () => {
  const open = controllerBodies["/open"];
  const person = { browser: "b1", who: "session-1", order: "1" };
  expect(open.safeParse({ ...person, who: null }).success).toBe(false);
  expect(open.safeParse({ ...person, ipv6: true }).success).toBe(false);
  expect(controllerBodies["/end"].safeParse({ ...person, who: undefined }).success).toBe(false);
});

it("exercises every request field on its own route", () => {
  for (const [path, schema] of Object.entries(controllerBodies)) {
    const seen = fixture.examples
      .filter((row) => row.path === path && row.status !== 400)
      .flatMap((row) => Object.keys(row.body));
    expect(new Set(seen), path).toEqual(new Set(Object.keys(schema.shape)));
  }
});

const get = { method: z.literal("GET"), path: z.string() };
const doorExchange = z.discriminatedUnion("status", [
  z.strictObject({ ...get, status: z.literal(303), location: z.string() }),
  z.strictObject({
    ...get,
    status: z.literal(403),
    answer: z.strictObject({ error: z.literal("parent") }),
  }),
  z.strictObject({
    ...get,
    status: z.literal(101),
    upgrade: z.literal("websocket"),
    origin: z.url().optional(),
    who: z.string().optional(),
  }),
  z.strictObject({
    method: z.literal("POST"),
    path: z.string(),
    relative: z.string(),
    status: z.literal(204),
  }),
  z.strictObject({
    ...get,
    status: z.literal(401),
    answer: z.strictObject({ error: z.literal("no proof"), open: z.literal(true) }),
  }),
  z.strictObject({
    ...get,
    status: z.literal(409),
    answer: z.strictObject({ error: z.enum(["signed out", "used"]), open: z.literal(true) }),
  }),
]);

it("checks the door's HTTP and WebSocket exchanges", () => {
  z.strictObject({
    v: z.literal(1),
    origin: z.url(),
    examples: z.array(doorExchange).nonempty(),
  }).parse(door);
});
