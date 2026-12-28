import { decisionForTest } from "../test-support/reviewed-request.js";
import { createId } from "@opensteer/core";
import { afterEach, expect, it, vi } from "vitest";
import { MockHostClient } from "../mock/mock-host-client.js";
import { MockPersonalHost } from "../mock/mock-personal-host.js";
import { mockPendingRequestsRevision } from "../mock/mock-scoped-personal.js";
import type { HostSnapshot } from "./client.js";
import { HttpHostClient } from "./host-session-client.js";
import { requestScope } from "./waiting-requests.js";
import type { ClientLifecycle } from "./lifecycle.js";

/*
 * The global waiting Requests converge on what the Host states after every event that can move
 * them: an answer elsewhere, an answer here, the app returning to the front, a repair.
 */

const disposals: (() => void)[] = [];
afterEach(() => {
  for (const dispose of disposals.splice(0)) dispose();
  vi.restoreAllMocks();
});

async function harness() {
  const seed = new MockHostClient({ latencyMs: 0, places: "absent", subagents: "needs" });
  await seed.load();
  const original = seed.getSnapshot.bind(seed);
  const all = original().waitingRequests;
  expect(all.length).toBeGreaterThan(0);
  // What the Host lists as pending; its shell count follows it. The bounded attention shows none.
  const host = { pending: all as HostSnapshot["waitingRequests"] };
  vi.spyOn(seed, "getSnapshot").mockImplementation(() => ({
    ...original(),
    waitingRequests: host.pending,
  }));
  const personal = new MockPersonalHost(seed);
  const lists: { release: () => void }[] = [];
  const control = {
    holdLists: false,
    failLists: 0,
    listCalls: 0,
    pageSize: undefined as number | undefined,
    dispatched: [] as unknown[],
    /** Holds the next answer until released with whether the Host accepts it. */
    holdAnswer: null as Promise<boolean> | null,
  };
  let foreground = () => {};
  let background = () => {};
  const lifecycle: ClientLifecycle = {
    getSnapshot: () => ({ network: "online", visibility: "foreground" }),
    onForeground: (listener) => {
      foreground = listener;
      return () => {};
    },
    onBackground: (listener) => {
      background = listener;
      return () => {};
    },
    onNetworkChange: () => () => {},
  };
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    capabilities: [],
    lifecycle,
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("/commands.dispatch")) {
        const command = JSON.parse(String(init?.body)) as { type: string; requestId?: string };
        if (command.type === "request.respond") {
          control.dispatched.push(command);
          const held = control.holdAnswer;
          control.holdAnswer = null;
          if (held && !(await held))
            // The Host refuses it and changes nothing: no revision moves.
            return Response.json(
              {
                ok: false,
                error: {
                  code: "conflict",
                  message: "Review the latest request.",
                  retryable: false,
                },
              },
              { status: 409 },
            );
          host.pending = host.pending.filter(({ request }) => request.id !== command.requestId);
          return Response.json({
            ok: true,
            data: { type: "request.respond", wasDuplicate: false },
          });
        }
      }
      if (!url.pathname.endsWith("/requests.list")) return personal.fetch(input, init);
      control.listCalls++;
      if (control.failLists > 0) {
        control.failLists--;
        return Response.json({
          ok: false,
          error: { code: "timeout", message: "Host busy", retryable: true },
        });
      }
      // The answer is what the Host listed when the read reached it.
      const answer = (await (await personal.fetch(input, init)).json()) as {
        data: {
          requests: unknown[];
          window: { hasMore: boolean; nextBefore?: string | null };
          pendingRequestsRevision: string;
        };
      };
      answer.data.requests = [...host.pending];
      // Read at the revision its shell states for the same list, as a Home reads it.
      answer.data.pendingRequestsRevision = mockPendingRequestsRevision(host.pending);
      if (control.pageSize !== undefined) {
        // The Host pages the list: `before` is the index the next page starts at.
        const before = JSON.parse(url.searchParams.get("input") ?? "{}").before as
          string | undefined;
        const start = before ? Number(before) : 0;
        const end = start + control.pageSize;
        answer.data.requests = host.pending.slice(start, end);
        answer.data.window = {
          ...answer.data.window,
          hasMore: end < host.pending.length,
          nextBefore: end < host.pending.length ? String(end) : null,
        };
      }
      if (!control.holdLists) return Response.json(answer);
      const held = Promise.withResolvers<void>();
      lists.push({ release: held.resolve });
      await held.promise;
      return Response.json(answer);
    },
    webSocketFactory: personal.connect,
  });
  disposals.push(() => {
    client.dispose();
    personal.dispose();
  });
  const ids = () => client.getSnapshot().waitingRequests.map(({ request }) => request.id);
  // A round trip after which anything the client started before it has been asked.
  const roundTrip = async () => {
    for (let index = 0; index < 3; index++) await client.rpc["auth.config"]({});
  };
  return {
    all,
    host,
    personal,
    client,
    control,
    lists,
    ids,
    roundTrip,
    foreground: () => foreground(),
    background: () => background(),
  };
}

it("says the list is current only once it is read at the pending revision the shell states", async () => {
  const f = await harness();
  f.control.holdLists = true;
  await f.client.load();
  const current = () => f.client.getSnapshot().waitingRequestsCurrent;
  // Lets every read the client makes answer, until the list it holds is the Home's.
  const readThrough = () =>
    vi.waitFor(() => {
      for (const list of f.lists.splice(0)) list.release();
      expect(current()).toBe(true);
    });
  await vi.waitFor(() => expect(f.lists.length).toBeGreaterThan(0));
  // The shell, and the tasks with it, are here; the asks are still being read.
  expect(current()).toBe(false);
  await readThrough();
  expect(f.ids()).toHaveLength(f.all.length);
  // One is answered elsewhere: the shell's stamp moves, and the list held is behind until read.
  f.host.pending = f.all.slice(1);
  f.personal.repairShell();
  await vi.waitFor(() => expect(f.lists.length).toBeGreaterThan(0));
  expect(current()).toBe(false);
  await readThrough();
  expect(f.ids()).toHaveLength(f.all.length - 1);
  // None left: nothing to read, and the empty list is the Home's.
  f.host.pending = [];
  f.personal.repairShell();
  await vi.waitFor(() => expect(f.ids()).toEqual([]));
  expect(current()).toBe(true);
});

it("never installs a list read before the last Request was answered elsewhere", async () => {
  const f = await harness();
  f.control.holdLists = true;
  await f.client.load();
  await vi.waitFor(() => expect(f.lists).toHaveLength(1));
  // Answered on another device while the first read is out: the Host's count goes to zero.
  f.host.pending = [];
  f.personal.repairShell();
  await f.roundTrip();
  for (const list of f.lists.splice(0)) list.release();
  await f.roundTrip();
  expect(f.ids()).toEqual([]);
});

it("reads the list again on returning to the front when its read was given up behind", async () => {
  const f = await harness();
  f.host.pending = [];
  await f.client.load();
  f.background();
  // A Request arrives while the app is behind; any read of it fails there.
  f.control.failLists = 1;
  f.host.pending = f.all;
  f.personal.repairShell();
  await f.roundTrip();
  f.foreground();
  // The failed read retries after its first backoff, a second.
  await vi.waitFor(
    () => expect(f.ids().sort()).toEqual(f.all.map(({ request }) => request.id).sort()),
    { timeout: 3_000 },
  );
});

it("drops a Request answered here at once, and an older list read never brings it back", async () => {
  const f = await harness();
  await f.client.load();
  await vi.waitFor(() => expect(f.ids()).toHaveLength(f.all.length));
  const answered = f.all[0]!.request.id;
  // A read that began before the answer, holding the Request as pending.
  f.control.holdLists = true;
  f.host.pending = [...f.all];
  f.personal.repairShell();
  const shown: string[][] = [];
  disposals.push(f.client.subscribe(() => shown.push(f.ids())));
  const answering = f.client.dispatch({
    idempotencyKey: "request:answer:test",
    ...decisionForTest({ id: answered, reviewedRevision: "1" }),
    response: { answers: { choice: ["yes"] }, kind: "form" },
    type: "request.respond",
  });
  expect(f.ids()).not.toContain(answered);
  await answering;
  f.control.holdLists = false;
  for (const list of f.lists.splice(0)) list.release();
  await f.roundTrip();
  expect(f.ids()).not.toContain(answered);
  expect(shown.some((ids) => ids.includes(answered))).toBe(false);
});

it("lets unrelated shell activity leave a list read in flight alone, and installs its answer", async () => {
  const f = await harness();
  f.control.holdLists = true;
  await f.client.load();
  await vi.waitFor(() => expect(f.lists).toHaveLength(1));
  // Other work keeps publishing shell frames; the pending Requests do not change.
  for (let frame = 0; frame < 5; frame++) {
    f.personal.repairShell();
    await f.roundTrip();
  }
  expect(f.lists).toHaveLength(1);
  f.control.holdLists = false;
  for (const list of f.lists.splice(0)) list.release();
  await vi.waitFor(() =>
    expect(f.ids().sort()).toEqual(f.all.map(({ request }) => request.id).sort()),
  );
  await f.roundTrip();
  // One read answered it: the frames neither displaced it nor queued reruns behind it.
  expect(f.control.listCalls).toBe(1);
});

it("lets a list read finish while unrelated shell activity keeps arriving", async () => {
  const f = await harness();
  f.control.holdLists = true;
  await f.client.load();
  await vi.waitFor(() => expect(f.lists).toHaveLength(1));
  // Other tasks move: the shell advances, its pending-Requests revision does not.
  for (let through = 1; through <= 5; through++) {
    f.personal.publish(String(1_000 + through));
    await f.roundTrip();
  }
  expect(f.lists).toHaveLength(1);
  f.lists.splice(0)[0]!.release();
  await vi.waitFor(() =>
    expect(f.ids().sort()).toEqual(f.all.map(({ request }) => request.id).sort()),
  );
  f.personal.publish("2000");
  await f.roundTrip();
  expect(f.lists).toHaveLength(0);
});

it("reads the list again when a listed Request changes but the count does not", async () => {
  const f = await harness();
  await f.client.load();
  await vi.waitFor(() => expect(f.ids()).toHaveLength(f.all.length));
  // The same Requests, one of them now asked from a renamed place: the count and the bounded
  // attention preview are unchanged; only the Host's pending-Requests revision moves.
  const [first, ...rest] = f.all;
  const renamed = {
    ...first!,
    subagent: { id: createId("executionNode"), title: "Renamed", within: null },
  };
  f.host.pending = [renamed, ...rest] as typeof f.all;
  f.personal.repairShell();
  await vi.waitFor(() =>
    expect(
      f.client.getSnapshot().waitingRequests.find(({ request }) => request.id === first!.request.id)
        ?.subagent?.title,
    ).toBe("Renamed"),
  );
});

it("lists every pending Request however many pages the Host serves them in", async () => {
  const f = await harness();
  // 2,001 pending Requests, 100 to a page: twenty-one pages.
  f.host.pending = Array.from({ length: 2_001 }, () => ({
    ...f.all[0]!,
    request: { ...f.all[0]!.request, id: `req_${crypto.randomUUID()}` as never },
  }));
  f.control.pageSize = 100;
  await f.client.load();
  await vi.waitFor(() => expect(f.ids()).toHaveLength(2_001), { timeout: 3_000 });
  expect(f.control.listCalls).toBe(21);
});

it("rereads the list on attach and return to the front only when the Host's Requests revision moved", async () => {
  const f = await harness();
  await f.client.load();
  await vi.waitFor(() => expect(f.ids()).toHaveLength(f.all.length));
  const reattach = async () => {
    const before = [...f.personal.sockets];
    for (const socket of f.personal.sockets) socket.close();
    await vi.waitFor(
      () => {
        expect([...f.personal.sockets].some((socket) => !before.includes(socket))).toBe(true);
        expect(f.client.getSnapshot().connection).toBe("connected");
      },
      { timeout: 3_000 },
    );
    await f.roundTrip();
  };
  const calls = f.control.listCalls;
  // Nothing changed: neither a reconnect nor a return to the front asks again.
  await reattach();
  f.background();
  f.foreground();
  await f.roundTrip();
  expect(f.control.listCalls).toBe(calls);
  // A Request was answered elsewhere while away (the Host's sequence moved): one read on reattach.
  f.host.pending = f.all.slice(1);
  for (const socket of f.personal.sockets) socket.close();
  f.personal.publish(String(BigInt(f.client.getSnapshot().revision) + 1_000n));
  await reattach();
  await vi.waitFor(() => expect(f.ids()).toHaveLength(f.all.length - 1));
  await f.roundTrip();
  expect(f.control.listCalls).toBe(calls + 1);
});

it("puts back a Request whose answer the Host refuses while the app is behind, ready to answer", async () => {
  const f = await harness();
  await f.client.load();
  await vi.waitFor(() => expect(f.ids()).toHaveLength(f.all.length));
  const target = f.all[0]!.request.id;
  const verdict = Promise.withResolvers<boolean>();
  f.control.holdAnswer = verdict.promise;
  const answer = () =>
    f.client.dispatch({
      idempotencyKey: `request:answer:${crypto.randomUUID()}`,
      ...decisionForTest({ id: target, reviewedRevision: "1" }),
      response: { answers: { choice: ["yes"] }, kind: "form" },
      type: "request.respond",
    });
  const refused = expect(answer()).rejects.toThrow();
  expect(f.ids()).not.toContain(target);
  f.background();
  verdict.resolve(false);
  await refused;
  f.foreground();
  await f.roundTrip();
  expect(f.ids()).toContain(target);
  // It can be answered again, and this time it goes.
  await answer();
  expect(f.ids()).not.toContain(target);
});

it("shows again on reattach a Request hidden only by an answer that never came back", async () => {
  const f = await harness();
  await f.client.load();
  await vi.waitFor(() => expect(f.ids()).toHaveLength(f.all.length));
  const target = f.all[0]!.request.id;
  // The answer never returns; the Host never received it.
  f.control.holdAnswer = new Promise<boolean>(() => undefined);
  void f.client
    .dispatch({
      idempotencyKey: "request:answer:lost",
      ...decisionForTest({ id: target, reviewedRevision: "1" }),
      response: { answers: { choice: ["yes"] }, kind: "form" },
      type: "request.respond",
    })
    .catch(() => undefined);
  expect(f.ids()).not.toContain(target);
  for (const socket of f.personal.sockets) socket.close();
  await vi.waitFor(() => expect(f.ids()).toContain(target), { timeout: 3_000 });
});

it("keeps the asks of a task, a connected agent and the Home each in a view of its own", () => {
  const threadId = createId("thread");
  const connectionId = createId("agentConnection");
  const task = requestScope({ kind: "task", threadId });
  const agent = requestScope({ kind: "agent", connectionId });
  const home = requestScope({ kind: "home" });
  // A task's asks are answered in the task, as its messages are.
  expect(task).toBe(threadId);
  expect(new Set([task, agent, home]).size).toBe(3);
  // Each agent's view is its own; the same agent's asks always meet in one.
  expect(requestScope({ kind: "agent", connectionId: createId("agentConnection") })).not.toBe(
    agent,
  );
  expect(requestScope({ kind: "agent", connectionId })).toBe(agent);
});
