/**
 * Many calls from one Home at once, as a scheduled run that wakes many parked browsers on one host
 * makes them. The agent port holds at most `homeConnectionsPerSource` connections from one
 * address and closes any more as soon as it accepts them, before a byte is read; the client must
 * neither open more than that nor lose a call that was closed undelivered.
 */
import { createPublicKey } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import {
  browserPoolAgentRequestsInFlight,
  callBrowserPoolAgent,
} from "@opensteer/browser-runtime-core/browser-pool-agent-wire";
import { homeConnectionsPerSource } from "./server.js";
import { homeKeyPair, startTestPoolAgent, testGuest, type TestPoolAgent } from "./test-support.js";

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

async function slots(count: number) {
  const agent: TestPoolAgent = await startTestPoolAgent();
  open.push(() => agent.close());
  const home = homeKeyPair();
  const endpoints = [];
  for (let i = 0; i < count; i++) {
    const slotId = `slot-many-${i}`;
    const summary = await agent.agent.createSlot({
      slotId,
      term: 1,
      homeKey: home.spki,
      guest: testGuest,
    });
    const agentKey = createPublicKey({
      key: Buffer.from(summary.controlKey, "base64"),
      format: "der",
      type: "spki",
    });
    endpoints.push({ slotId, endpoint: { url: agent.url, homeKey: home.privateKey, agentKey } });
  }
  return endpoints;
}

it("answers every one of many more calls at once than one Home's share of the agent port", async () => {
  const many = await slots(3);
  const calls = Array.from(
    { length: homeConnectionsPerSource * 3 },
    (_, i) => many[i % many.length]!,
  );
  const answered = await Promise.allSettled(
    calls.map(({ slotId, endpoint }) =>
      callBrowserPoolAgent(endpoint, slotId, 1, { op: "status" }),
    ),
  );
  const lost = answered.filter((outcome) => outcome.status === "rejected");
  expect(lost.map((outcome) => String((outcome as PromiseRejectedResult).reason))).toEqual([]);
});

it("sends a call again when its connection was closed before any answer, and only then", async () => {
  const { slotId, endpoint } = (await slots(1))[0]!;
  let attempts = 0;
  const closedUnread = (cause: string) =>
    Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error(cause), { code: cause }),
    });
  const flaky: typeof fetch = async (input, init) => {
    attempts += 1;
    if (attempts === 1) throw closedUnread("UND_ERR_SOCKET");
    return fetch(input, init);
  };
  await expect(
    callBrowserPoolAgent({ ...endpoint, fetch: flaky }, slotId, 1, { op: "status" }),
  ).resolves.toMatchObject({ op: "status" });
  expect(attempts).toBe(2);

  // A deadline or a refusal is not a call the agent never read: it is not sent again.
  attempts = 0;
  const late: typeof fetch = async () => {
    attempts += 1;
    throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
  };
  await expect(
    callBrowserPoolAgent({ ...endpoint, fetch: late }, slotId, 1, { op: "status" }),
  ).rejects.toThrow(/timeout/u);
  expect(attempts).toBe(1);
});

it("dates a call when its turn comes, not when it joined the queue", async () => {
  const { slotId, endpoint } = (await slots(1))[0]!;
  const started = Date.now();
  let clock = started;
  const issued: number[] = [];
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  // The first calls, one Home's whole share, wait at the agent; one more waits for its turn.
  const slow: typeof fetch = async (input, init) => {
    const envelope = JSON.parse(String(init?.body)) as { issuedAt: string };
    issued.push(Date.parse(envelope.issuedAt));
    if (issued.length <= browserPoolAgentRequestsInFlight) await held;
    return fetch(input, init);
  };
  const calls = Array.from({ length: browserPoolAgentRequestsInFlight + 1 }, () =>
    callBrowserPoolAgent({ ...endpoint, fetch: slow, now: () => clock }, slotId, 1, {
      op: "status",
    }),
  );
  await expect.poll(() => issued.length).toBe(browserPoolAgentRequestsInFlight);
  clock = started + 2_000;
  release();
  await expect(Promise.all(calls)).resolves.toHaveLength(browserPoolAgentRequestsInFlight + 1);
  expect(issued.slice(0, browserPoolAgentRequestsInFlight)).toEqual(
    Array.from({ length: browserPoolAgentRequestsInFlight }, () => started),
  );
  expect(issued.at(-1)).toBe(started + 2_000);
});
