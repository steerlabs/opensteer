import { createMessageOutboxStorage } from "./message-outbox-storage.js";
import { groupTranscriptEntries } from "./agent-activity-model.js";
import { splitLocalMessages, waitingMessageRows } from "./message-delivery-view.js";
import { visibleTranscript } from "./transcript.js";
import type { TranscriptEntry } from "./client.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createId, opensteerMovedReason } from "@opensteer/core";
import {
  createMessageOutbox,
  projectMessageOutbox,
  sameTranscript,
  type MessageOutbox,
  type OutboxAcknowledgement,
  type StoredMessage,
} from "./message-outbox.js";
import { controlledClientSession } from "../test-support/client-connection.js";
import { HostClientRequestError } from "./client.js";
import { presentMessageDelivery } from "../feedback/client-issue.js";
import { HostTransportError } from "../connections/host-transport-error.js";
import { startedTaskId, type OutboxCommand } from "./pending-send.js";
import {
  clientLoginId,
  clientScopeKey,
  type ClientLoginId,
  type ClientScope,
} from "../connections/connection-controller.js";

const threadId = createId("thread");
const quotedId = createId("message");
const command = (key: string) => ({
  type: "thread.sendMessage" as const,
  threadId,
  content: [{ type: "text" as const, text: key }],
  delivery: "queue" as const,
  idempotencyKey: key,
});
function storage() {
  const records = new Map<string, string>();
  let refuse = false;
  let refuseRemoval = false;
  const port = createMessageOutboxStorage({
    async read(key) {
      return records.get(key) ?? null;
    },
    async write(key, value) {
      if (refuse) throw new Error("disk unavailable");
      if (refuseRemoval && JSON.parse(value).entries.length === 0) throw new Error("disk full");
      records.set(key, value);
    },
    async remove(key) {
      if (refuse) throw new Error("disk unavailable");
      records.delete(key);
    },
    async keys() {
      return [...records.keys()];
    },
  });
  return {
    port,
    records,
    refuse(value: boolean) {
      refuse = value;
    },
    refuseRemoval(value: boolean) {
      refuseRemoval = value;
    },
  };
}
afterEach(() => vi.useRealTimers());
describe("app lifetime message delivery", () => {
  it("holds the send from the first write through the background acknowledgement", async () => {
    vi.useFakeTimers();
    const session = controlledClientSession();
    session.change({ phase: "recovering" });
    const pendingSends = vi.fn(),
      dispatch = vi.fn(async () => ({ messageId: "ack", threadId: "thr_acknowledged" }));
    Object.assign(session.connection, { pendingSends });
    const outbox = createMessageOutbox({
      session,
      storage: storage().port,
      drafts: { restore: async () => "restored" },
      dispatch,
    });
    const put = outbox.enqueue(command("send-from-phone"));
    expect(pendingSends).toHaveBeenLastCalledWith(true);
    await put;
    session.change({
      phase: "ready",
      visibility: "background",
      sendingInBackground: true,
      readyRevision: 2,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(pendingSends).toHaveBeenLastCalledWith(false);
    outbox.dispose();
  });
  it("queues FIFO offline and blocks the thread behind a rejected head until Edit succeeds", async () => {
    vi.useFakeTimers();
    const session = controlledClientSession();
    session.change({ phase: "recovering" });
    const store = storage();
    const sent: string[] = [];
    let occupied = true;
    const outbox = createMessageOutbox({
      session,
      storage: store.port,
      drafts: { restore: async () => (occupied ? "occupied" : "restored") },
      dispatch: async (cmd) => {
        sent.push(cmd.idempotencyKey);
        if (cmd.idempotencyKey === "first")
          throw new HostClientRequestError({
            code: "forbidden",
            message: "secret",
            status: 403,
            retryable: false,
          });
        return { messageId: "server-second", threadId: "thr_acknowledged" };
      },
    });
    await outbox.enqueue(command("first"));
    await outbox.enqueue(command("second"));
    expect(sent).toEqual([]);
    session.change({ phase: "ready", readyRevision: 2 });
    await vi.advanceTimersByTimeAsync(0);
    expect(outbox.getSnapshot().messages.map((row) => row.phase)).toEqual(["rejected", "waiting"]);
    expect(sent).toEqual(["first"]);
    await outbox.restoreDraft("first");
    expect(outbox.getSnapshot().messages).toHaveLength(2);
    occupied = false;
    await outbox.restoreDraft("first");
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual(["first", "second"]);
    expect(outbox.getSnapshot().messages).toEqual([]);
    outbox.dispose();
  });
  it("goes on waiting when the computer it is sent to says that Opensteer has moved", async () => {
    vi.useFakeTimers();
    const refusal = (reason: string, retryable: boolean) =>
      new HostClientRequestError({
        code: "conflict",
        message: "Opensteer moves",
        reason,
        retryable,
        status: 409,
      });
    // Switching, then moved while that computer still runs, then the new one.
    const answers = [refusal("home-waiting", true), refusal(opensteerMovedReason, false)];
    const sent: string[] = [];
    const outbox = createMessageOutbox({
      session: controlledClientSession(),
      storage: storage().port,
      drafts: { restore: async () => "restored" },
      dispatch: async (cmd) => {
        const refused = answers.shift();
        if (refused) throw refused;
        sent.push(cmd.idempotencyKey);
        return { messageId: "message", threadId: "thr_acknowledged" };
      },
    });
    await outbox.enqueue(command("in the pause"));
    await vi.advanceTimersByTimeAsync(0);
    while (answers.length) await vi.advanceTimersByTimeAsync(500);
    expect(outbox.getSnapshot().messages).toMatchObject([{ phase: "waiting" }]);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(sent).toEqual(["in the pause"]);
    expect(outbox.getSnapshot().messages).toEqual([]);
    outbox.dispose();
  });
  it("replays the same frozen command after a lost ack and restart without cross-login sending", async () => {
    vi.useFakeTimers();
    const session = controlledClientSession(),
      store = storage();
    const accepted = new Map<string, string>();
    const sent: unknown[] = [];
    let loseAck = true;
    const dispatch = async (cmd: OutboxCommand) => {
      sent.push(structuredClone(cmd));
      accepted.set(cmd.idempotencyKey, "message");
      if (loseAck) throw new HostTransportError("timed-out");
      return { messageId: "message", threadId: "thr_acknowledged" };
    };
    const options = {
      session,
      storage: store.port,
      drafts: { restore: async () => "restored" as const },
      dispatch,
    };
    let outbox = createMessageOutbox(options);
    await outbox.enqueue(command("same-key"));
    await vi.advanceTimersByTimeAsync(0);
    expect(outbox.getSnapshot().messages[0]).toMatchObject({ attempted: true, phase: "waiting" });
    await expect(outbox.discard("same-key")).rejects.toThrow();
    outbox.dispose();
    session.change({
      scope: {
        ...session.connection.getSnapshot().scope!,
        loginId: clientLoginId("different-login"),
      },
      epoch: 2,
    });
    outbox = createMessageOutbox(options);
    await vi.advanceTimersByTimeAsync(2000);
    expect(sent).toHaveLength(1);
    outbox.dispose();
    session.change({
      scope: { ...session.connection.getSnapshot().scope!, loginId: clientLoginId("login") },
      epoch: 3,
    });
    loseAck = false;
    outbox = createMessageOutbox(options);
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual([command("same-key"), command("same-key")]);
    expect(accepted.size).toBe(1);
    expect(outbox.getSnapshot().messages).toEqual([]);
    outbox.dispose();
  });
  describe("what waited before the Opensteer moved", () => {
    const moved = (scope: ClientScope): ClientScope => ({
      ...scope,
      authorityKey: "the key after the move",
      loginId: clientLoginId("sign-in after the move"),
    });
    /** One message that was tried once and never answered, as the pause of a move leaves it. */
    async function waiting(own: ClientLoginId | null = null) {
      vi.useFakeTimers();
      const session = controlledClientSession(),
        store = storage();
      const home = session.connection.getSnapshot().scope!;
      const sent: string[] = [];
      /** The sign-ins the moved Opensteer lists; null while it can't be asked. */
      const signIns: { kept: ReadonlySet<ClientLoginId> | null; own: ClientLoginId | null } = {
        kept: new Set(),
        own: null,
      };
      let answers = false;
      const open = () =>
        createMessageOutbox({
          session,
          storage: store.port,
          signIn: () => signIns.own,
          signInsKept: async () => {
            if (!signIns.kept) throw new HostTransportError("timed-out");
            return signIns.kept;
          },
          drafts: { restore: async () => "restored" as const },
          dispatch: async (cmd) => {
            if (!answers) throw new HostTransportError("timed-out");
            sent.push(cmd.idempotencyKey);
            return { messageId: "message", threadId: "thr_acknowledged" };
          },
        });
      const outbox = open();
      signIns.own = own;
      await outbox.enqueue(command("in the pause"));
      await vi.advanceTimersByTimeAsync(0);
      expect(outbox.getSnapshot().messages[0]).toMatchObject({ phase: "waiting", attempted: true });
      answers = true;
      let epoch = 1;
      const go = async (scope: ClientScope) => {
        session.change({ scope, epoch: ++epoch });
        await vi.advanceTimersByTimeAsync(120_000);
      };
      const put = (place: ClientScope, id: string, thread: typeof threadId, order: number) =>
        store.port.put(place, {
          localId: id,
          command: { ...command(id), threadId: thread },
          createdAt: new Date().toISOString(),
          order,
          attempted: false,
          phase: "waiting",
        });
      const answer = (value: boolean) => (answers = value);
      return { answer, go, home, open, outbox, put, sent, session, signIns, store };
    }
    const rows = (outbox: MessageOutbox) =>
      outbox.getSnapshot().messages.map((row) => [row.localId, row.phase, row.rejection?.code]);

    it("goes out by itself, once and in its order, where its sign-in is still known", async () => {
      const { go, home, outbox, put, sent, signIns, store } = await waiting();
      await put(home, "after it", threadId, 2);
      signIns.kept = new Set([home.loginId]);
      await go(moved(home));
      expect(sent).toEqual(["in the pause", "after it"]);
      expect(rows(outbox)).toEqual([]);
      expect(store.records.size).toBe(0);
      await go(home);
      await go(moved(home));
      expect(sent).toHaveLength(2);
      outbox.dispose();
    });
    describe("when its computer signs in there once more before it went out", () => {
      const again = (home: ClientScope, name = "signed in once more") => ({
        ...moved(home),
        loginId: clientLoginId(name),
      });
      /** It has come along to the first sign-in there, and waits. */
      async function arrived() {
        const it = await waiting();
        const first = moved(it.home);
        it.signIns.kept = new Set([it.home.loginId, first.loginId]);
        it.answer(false);
        await it.go(first);
        expect(rows(it.outbox)).toEqual([["in the pause", "waiting", undefined]]);
        it.answer(true);
        return { ...it, first };
      }
      it("comes along, and goes out by itself while both sign-ins are known", async () => {
        const { go, home, outbox, sent, store } = await arrived();
        await go(again(home));
        expect(sent).toEqual(["in the pause"]);
        expect(rows(outbox)).toEqual([]);
        expect(store.records.size).toBe(0);
        outbox.dispose();
      });
      it("is shown and not sent where either of them was ended", async () => {
        for (const ended of ["first", "home"] as const) {
          const it = await arrived();
          it.signIns.kept = new Set([(ended === "first" ? it.home : it.first).loginId]);
          await it.go(again(it.home));
          expect(rows(it.outbox), ended).toEqual([["in the pause", "rejected", "unconfirmed"]]);
          expect(it.sent, ended).toEqual([]);
          // Refused now, it is as private to its sign-in as any other.
          await it.go(again(it.home, "another day"));
          expect(rows(it.outbox), ended).toEqual([]);
          expect(it.sent, ended).toEqual([]);
          it.outbox.dispose();
        }
      });
      it("never comes to someone else", async () => {
        const { first, go, home, outbox, sent, signIns } = await arrived();
        signIns.kept = new Set([home.loginId, first.loginId]);
        await go({ ...again(home), viewerId: "someone else" });
        expect(rows(outbox)).toEqual([]);
        expect(sent).toEqual([]);
        outbox.dispose();
      });
    });
    it("knows its sign-in by the name the Opensteer has for it, as on a phone", async () => {
      const session = clientLoginId("the session at the Home");
      const { go, home, outbox, sent, signIns } = await waiting(session);
      signIns.kept = new Set([session]);
      await go(moved(home));
      expect(sent).toEqual(["in the pause"]);
      outbox.dispose();
      const other = await waiting(session);
      // The device's own name for it proves nothing there.
      other.signIns.kept = new Set([other.home.loginId]);
      await other.go(moved(other.home));
      expect(rows(other.outbox)).toEqual([["in the pause", "rejected", "unconfirmed"]]);
      expect(other.sent).toEqual([]);
      other.outbox.dispose();
    });
    it("goes out though another window was sending it when the pause began", async () => {
      const { go, home, outbox, sent, signIns, store } = await waiting();
      const [[name, raw]] = [...store.records] as [[string, string]];
      const record = JSON.parse(raw);
      const lease = { id: globalThis.crypto.randomUUID(), expiresAt: Date.now() + 86_400_000 };
      Object.assign(record.entries[0], { phase: "sending", lease });
      store.records.set(name, JSON.stringify(record));
      signIns.kept = new Set([home.loginId]);
      await go(moved(home));
      expect(sent).toEqual(["in the pause"]);
      expect(rows(outbox)).toEqual([]);
      outbox.dispose();
    });
    it.each([
      ["a restore ended every sign-in", new Set<ClientLoginId>()],
      ["only other sign-ins are known", new Set([clientLoginId("another browser")])],
      ["the sign-ins can't be read", null],
    ])("waits for the person where %s", async (_why, kept) => {
      const { go, home, outbox, sent, signIns } = await waiting();
      signIns.kept = kept;
      await go(moved(home));
      expect(rows(outbox)).toEqual([["in the pause", "rejected", "unconfirmed"]]);
      expect(sent).toEqual([]);
      outbox.dispose();
    });
    it("never goes out for someone else, whatever sign-ins are known", async () => {
      const { go, home, outbox, sent, signIns } = await waiting();
      signIns.kept = new Set([home.loginId]);
      await go({ ...moved(home), viewerId: "someone else" });
      await go({ ...moved(home), deploymentId: "another Opensteer" });
      // The same key is the same computer: only the sign-in is another one.
      await go({ ...home, loginId: clientLoginId("next sign-in") });
      expect(rows(outbox)).toEqual([]);
      expect(sent).toEqual([]);
      outbox.dispose();
    });
    it("is shown unconfirmed and goes out once, when the person says so", async () => {
      const { go, home, outbox, sent, store } = await waiting();
      await go(moved(home));
      expect(rows(outbox)).toEqual([["in the pause", "rejected", "unconfirmed"]]);
      expect(sent).toEqual([]);
      expect(store.records.size).toBe(1);
      await outbox.retry("in the pause");
      await vi.advanceTimersByTimeAsync(0);
      expect(sent).toEqual(["in the pause"]);
      expect(rows(outbox)).toEqual([]);
      expect(store.records.size).toBe(0);
      outbox.dispose();
    });
    it("goes away by itself when its task shows that it arrived", async () => {
      const { go, home, outbox, sent, store } = await waiting();
      await go(moved(home));
      outbox.observe([{ id: "message", clientSendKey: "in the pause" }]);
      await vi.advanceTimersByTimeAsync(0);
      expect(rows(outbox)).toEqual([]);
      expect(sent).toEqual([]);
      expect(store.records.size).toBe(0);
      outbox.dispose();
    });
    it("stays unseen until the moved Opensteer has confirmed who is signed in", async () => {
      const { go, home, outbox, sent, session, store } = await waiting();
      session.change({ phase: "recovering" });
      await go(moved(home));
      expect(rows(outbox)).toEqual([]);
      // It says so: nobody may call a task missing that it is about to send.
      expect(outbox.getSnapshot().loading).toBe(true);
      expect(store.records.size).toBe(1);
      session.change({ phase: "ready", readyRevision: 2 });
      await vi.advanceTimersByTimeAsync(0);
      expect(rows(outbox)).toEqual([["in the pause", "rejected", "unconfirmed"]]);
      expect(outbox.getSnapshot().loading).toBe(false);
      expect(sent).toEqual([]);
      outbox.dispose();
    });
    it("stays unseen by another person, in another Opensteer and after a mere new sign-in", async () => {
      const { go, home, outbox, sent } = await waiting();
      await go({ ...home, loginId: clientLoginId("next sign-in") });
      expect(rows(outbox)).toEqual([]);
      await go({ ...moved(home), viewerId: "someone else" });
      expect(rows(outbox)).toEqual([]);
      await go({ ...moved(home), deploymentId: "another Opensteer" });
      expect(rows(outbox)).toEqual([]);
      await go(moved(home));
      expect(rows(outbox)).toEqual([["in the pause", "rejected", "unconfirmed"]]);
      expect(sent).toEqual([]);
      outbox.dispose();
    });
    it("just goes on waiting where this very sign-in kept it under the bare address", async () => {
      const { go, home, outbox, sent, store } = await waiting();
      const known = { ...home, authorityKey: JSON.stringify(["the Home", "its key"]) };
      await go({ ...known, loginId: clientLoginId("next sign-in") });
      await go({ ...known, accountLoginId: "another account sign-in" });
      await go({ ...known, viewerId: "someone else" });
      await go({ ...known, deploymentId: "another Opensteer" });
      expect(rows(outbox)).toEqual([]);
      expect(sent).toEqual([]);
      await go(known);
      expect(sent).toEqual(["in the pause"]);
      expect(rows(outbox)).toEqual([]);
      expect(store.records.size).toBe(0);
      await go(home);
      expect(sent).toEqual(["in the pause"]);
      outbox.dispose();
    });
    it("stands once when the Opensteer moves back, and not at all once it was removed", async () => {
      const { go, home, open, outbox, sent, store } = await waiting();
      await go(moved(home));
      await go(home);
      expect(rows(outbox)).toEqual([["in the pause", "rejected", "unconfirmed"]]);
      await go(moved(home));
      expect(rows(outbox)).toEqual([["in the pause", "rejected", "unconfirmed"]]);
      await outbox.removeLocalCopy("in the pause");
      await go(home);
      expect(rows(outbox)).toEqual([]);
      outbox.dispose();
      const restarted = open();
      await go(moved(home));
      expect(rows(restarted)).toEqual([]);
      expect(sent).toEqual([]);
      expect([...store.records.values()].flatMap((raw) => JSON.parse(raw).entries)).toEqual([]);
      restarted.dispose();
    });
    it("comes back once when the app stops between the two writes", async () => {
      const { go, home, outbox, sent, store } = await waiting();
      const [[name, before]] = [...store.records] as [[string, string]];
      await go(moved(home));
      store.records.set(name, before);
      await go({ ...home, viewerId: "someone else" });
      await go(moved(home));
      expect(rows(outbox)).toEqual([["in the pause", "rejected", "unconfirmed"]]);
      expect(store.records.has(name)).toBe(false);
      expect(sent).toEqual([]);
      outbox.dispose();
    });
    it("brings back however many wait, and what has no room as soon as there is some", async () => {
      const { go, home, outbox, put, sent, store } = await waiting();
      const others = Array.from({ length: 4 }, () => createId("thread"));
      // One task takes 20 at most, so what an even earlier key left for it does not fit at once.
      const earlier = { ...home, authorityKey: "an even earlier key" };
      for (let n = 2; n <= 20; n++) await put(home, `same ${n}`, threadId, n);
      for (const n of [21, 22]) await put(earlier, `same ${n}`, threadId, n);
      for (const [n, thread] of others.entries()) await put(home, `other ${n}`, thread, 30 + n);
      await go(moved(home));
      expect(rows(outbox)).toHaveLength(24);
      expect(rows(outbox).every(([, phase]) => phase === "rejected")).toBe(true);
      const shown = () => rows(outbox).map(([id]) => id);
      expect(shown()).not.toContain("same 21");
      expect((await store.port.load(earlier)).map((row) => row.localId)).toEqual([
        "same 21",
        "same 22",
      ]);
      await outbox.removeLocalCopy("in the pause");
      await outbox.removeLocalCopy("same 2");
      await vi.advanceTimersByTimeAsync(30_000);
      expect(shown()).toEqual(expect.arrayContaining(["same 21", "same 22"]));
      expect(await store.port.load(earlier)).toEqual([]);
      expect(sent).toEqual([]);
      outbox.dispose();
    });
    it("does not show again in one window what another has settled", async () => {
      const { go, home, open, outbox, put, sent, store } = await waiting();
      for (let n = 2; n <= 20; n++) await put(home, `same ${n}`, threadId, n);
      await put({ ...home, authorityKey: "an even earlier key" }, "same 21", threadId, 21);
      const other = open();
      await go(moved(home));
      for (const window of [outbox, other]) expect(rows(window)).toHaveLength(20);
      await other.removeLocalCopy("same 2");
      expect(rows(other).map(([id]) => id)).toContain("same 21");
      other.observe([{ id: "message", clientSendKey: "same 21" }]);
      await vi.advanceTimersByTimeAsync(60_000);
      for (const window of [outbox, other]) {
        expect(rows(window)).toHaveLength(19);
        expect(rows(window).map(([id]) => id)).not.toContain("same 21");
      }
      expect([...store.records.values()].join()).not.toContain("same 21");
      expect(sent).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
      outbox.dispose();
      other.dispose();
    });
    it("keeps a refusal's own words, and a record no one can read holds nothing up", async () => {
      const { go, home, outbox, sent, store } = await waiting();
      const [[name, raw]] = [...store.records] as [[string, string]];
      const record = JSON.parse(raw);
      Object.assign(record.entries[0], {
        phase: "rejected",
        rejection: { code: "rejected", reason: "message-too-long" },
      });
      store.records.set(name, JSON.stringify(record));
      store.records.set("message-outbox-v1-broken", "{ interrupted write");
      await go(moved(home));
      expect(outbox.getSnapshot().messages).toMatchObject([
        { phase: "rejected", rejection: { code: "rejected", reason: "message-too-long" } },
      ]);
      await outbox.enqueue({ ...command("next"), threadId: createId("thread") });
      await vi.advanceTimersByTimeAsync(0);
      expect(sent).toEqual(["next"]);
      expect(store.records.get("message-outbox-v1-broken")).toBe("{ interrupted write");
      outbox.dispose();
    });
  });
  it("keeps a whole new task offline, starts each on its own, and replays a lost answer", async () => {
    vi.useFakeTimers();
    const session = controlledClientSession();
    session.change({ phase: "recovering" });
    const store = storage();
    const sent: OutboxCommand[] = [];
    const made = new Map<string, string>();
    let loseAnswer = true;
    const options = {
      session,
      storage: store.port,
      drafts: { restore: async () => "restored" as const },
      dispatch: async (cmd: OutboxCommand) => {
        sent.push(cmd);
        if (cmd.idempotencyKey === "refused")
          throw new HostClientRequestError({ code: "conflict", message: "no", status: 409 });
        // As the Home does: the same key is the same task.
        if (!made.has(cmd.idempotencyKey)) made.set(cmd.idempotencyKey, createId("thread"));
        if (loseAnswer) throw new HostTransportError("timed-out");
        return { messageId: createId("message"), threadId: made.get(cmd.idempotencyKey)! };
      },
    };
    const start = (key: string) => ({
      type: "thread.start" as const,
      content: [{ type: "text" as const, text: key }],
      execution: {
        harnessInstanceId: createId("harnessInstance"),
        modelSelection: { modelId: "gpt-6", options: {}, providerId: "openai" },
        accessMode: "approval-required" as const,
      },
      idempotencyKey: key,
    });
    let outbox = createMessageOutbox(options);
    const kept = start("kept");
    await outbox.enqueue(start("refused"));
    await outbox.enqueue(kept);
    expect(sent).toEqual([]);
    outbox.dispose();
    outbox = createMessageOutbox(options);
    session.change({ phase: "ready", readyRevision: 2 });
    await vi.advanceTimersByTimeAsync(0);
    // A refused task holds nothing else back.
    expect(outbox.getSnapshot().messages.map(({ localId, phase }) => [localId, phase])).toEqual([
      ["refused", "rejected"],
      ["kept", "waiting"],
    ]);
    expect(outbox.getSnapshot().started.size).toBe(0);
    loseAnswer = false;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sent.filter((cmd) => cmd.idempotencyKey === "kept")).toEqual([kept, kept]);
    expect(made.size).toBe(1);
    const task = made.get("kept")!;
    expect(outbox.getSnapshot().started.get("kept")?.threadId).toBe(task);
    // The task shows what started it, at once and only until its own transcript is here.
    const viewer = createId("user");
    const project = (entries: readonly TranscriptEntry[]) =>
      projectMessageOutbox(outbox.getSnapshot(), task, entries, viewer);
    const first = project([]);
    expect(first).toMatchObject([{ kind: "message", body: "kept", clientSendKey: "kept" }]);
    expect(first[0]).not.toHaveProperty("localDelivery");
    expect(project([])).toBe(first);
    expect(project([{ ...first[0]!, id: "from-home" } as TranscriptEntry])).toHaveLength(1);
    outbox.dispose();
  });
  it("draws a start in the task it names while it waits, once refused, and after it is made", async () => {
    vi.useFakeTimers();
    const session = controlledClientSession();
    session.change({ phase: "recovering" });
    const viewer = createId("user");
    let refuse = true;
    const outbox = createMessageOutbox({
      session,
      storage: storage().port,
      drafts: { restore: async () => "restored" as const },
      dispatch: async ({ threadId }) => {
        if (refuse)
          throw new HostClientRequestError({ code: "forbidden", message: "no", status: 403 });
        return { messageId: createId("message"), threadId: threadId! };
      },
    });
    const enqueue = (key: string) =>
      outbox.enqueue({
        type: "thread.start",
        threadId: startedTaskId(key),
        content: [{ type: "text", text: "Tidy up" }],
        idempotencyKey: key,
      });
    const drawn = (key = "named") =>
      projectMessageOutbox(outbox.getSnapshot(), startedTaskId(key), [], viewer);
    await enqueue("named");
    expect(drawn()).toMatchObject([
      { body: "Tidy up", clientSendKey: "named", localDelivery: { phase: "waiting" } },
    ]);
    expect(splitLocalMessages(drawn(), true, false, true).transcript).toHaveLength(1);
    session.change({ phase: "ready", readyRevision: 2 });
    await vi.advanceTimersByTimeAsync(0);
    expect(drawn()).toMatchObject([{ localDelivery: { phase: "rejected" } }]);
    // It opens its task's first run, so it stands in the transcript, not behind it.
    expect(splitLocalMessages(drawn(), true).transcript).toHaveLength(1);
    expect(outbox.getSnapshot().started.size).toBe(0);

    refuse = false;
    await enqueue("made");
    await vi.advanceTimersByTimeAsync(0);
    expect(drawn("made")).toMatchObject([{ body: "Tidy up", clientSendKey: "made" }]);
    expect(drawn("made")[0]).not.toHaveProperty("localDelivery");
    outbox.dispose();
  });
  it("does not dispatch before durable storage and resumes a crash after persist", async () => {
    vi.useFakeTimers();
    const session = controlledClientSession();
    session.change({ phase: "recovering" });
    const store = storage();
    let sent = 0;
    const options = {
      session,
      storage: store.port,
      drafts: { restore: async () => "restored" as const },
      dispatch: async () => {
        sent++;
        return { messageId: "message", threadId: "thr_acknowledged" };
      },
    };
    let outbox = createMessageOutbox(options);
    store.refuse(true);
    await expect(outbox.enqueue(command("not-persisted"))).rejects.toThrow();
    expect(sent).toBe(0);
    store.refuse(false);
    await outbox.enqueue(command("persisted"));
    outbox.dispose();
    outbox = createMessageOutbox(options);
    session.change({ phase: "ready", readyRevision: 2 });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toBe(1);
    expect(outbox.getSnapshot().messages).toEqual([]);
    outbox.dispose();
  });
  it("requires review of an unscoped legacy message and settles it from a verified Host observation", async () => {
    vi.useFakeTimers();
    const session = controlledClientSession(),
      store = storage();
    let legacy = [command("legacy")];
    const sent: string[] = [];
    const outbox = createMessageOutbox({
      session,
      storage: store.port,
      legacy: {
        load: async () => legacy.map((command) => ({ command })),
        remove: async (_scope, key) => {
          legacy = legacy.filter((entry) => entry.idempotencyKey !== key);
        },
      },
      drafts: { restore: async () => "occupied" },
      dispatch: async (command) => {
        sent.push(command.idempotencyKey);
        return { messageId: command.idempotencyKey, threadId: "thr_acknowledged" };
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    await outbox.enqueue(command("new"));
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual([]);
    expect(outbox.getSnapshot().messages[0]).toMatchObject({
      phase: "rejected",
      attempted: true,
      rejection: { code: "unconfirmed" },
    });
    await outbox.restoreDraft("legacy");
    expect(outbox.getSnapshot().messages).toHaveLength(2);
    await expect(outbox.discard("legacy")).rejects.toThrow();
    outbox.observe([{ id: "existing-server-message", clientSendKey: "legacy" }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual(["new"]);
    expect(outbox.getSnapshot().messages).toEqual([]);
    expect(legacy).toEqual([]);
    outbox.dispose();
  });
  it("recovers unavailable storage without resending a refused head", async () => {
    vi.useFakeTimers();
    const session = controlledClientSession(),
      store = storage();
    let sends = 0;
    const outbox = createMessageOutbox({
      session,
      storage: store.port,
      drafts: { restore: async () => "restored" },
      dispatch: async () => {
        sends++;
        store.refuse(true);
        throw new HostClientRequestError({
          code: "forbidden",
          status: 403,
          message: "Private refusal",
          retryable: false,
        });
      },
    });
    await outbox.enqueue(command("refused"));
    await vi.advanceTimersByTimeAsync(0);
    expect(outbox.getSnapshot()).toMatchObject({
      issue: { code: "storage-unavailable" },
      messages: [{ phase: "rejected" }],
    });
    store.refuse(false);
    await vi.advanceTimersByTimeAsync(500);
    expect(outbox.getSnapshot()).toMatchObject({ issue: null, messages: [{ phase: "rejected" }] });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sends).toBe(1);
    outbox.dispose();
  });
  it("keeps delivery confirmed when post-ack housekeeping fails", async () => {
    vi.useFakeTimers();
    const session = controlledClientSession(),
      store = storage();
    let sends = 0;
    const outbox = createMessageOutbox({
      session,
      storage: store.port,
      drafts: { restore: async () => "restored" },
      onConfirmed: async () => {
        throw new Error("notification registration failed");
      },
      onDiscarded: () => {
        throw new Error("file cleanup failed");
      },
      dispatch: async () => {
        sends++;
        return { messageId: "delivered", threadId: "thr_acknowledged" };
      },
    });
    await outbox.enqueue(command("confirmed"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(outbox.getSnapshot()).toMatchObject({ messages: [], issue: null });
    expect(sends).toBe(1);
    outbox.dispose();
  });
  it("bounds the queue without replacing an earlier message", async () => {
    vi.useFakeTimers();
    const session = controlledClientSession(),
      store = storage();
    session.change({ phase: "recovering" });
    const outbox = createMessageOutbox({
      session,
      storage: store.port,
      drafts: { restore: async () => "restored" },
      dispatch: async () => {
        throw new Error("Must stay local while offline");
      },
    });
    for (let i = 0; i < 20; i++) await outbox.enqueue(command(`entry-${i}`));
    await expect(outbox.enqueue(command("overflow"))).rejects.toThrow();
    expect(outbox.getSnapshot().issue?.code).toBe("queue-full");
    expect(outbox.getSnapshot().messages.map((entry) => entry.localId)).toEqual(
      Array.from({ length: 20 }, (_, i) => `entry-${i}`),
    );
    outbox.dispose();
  });
  it("fences dispatch when the login changes during persistence", async () => {
    vi.useFakeTimers();
    const session = controlledClientSession(),
      store = storage();
    let persist!: () => void;
    const put = store.port.put;
    store.port.put = async (scope, entry, options) => {
      const saved = await put(scope, entry, options);
      await new Promise<void>((resolve) => {
        persist = resolve;
      });
      return saved;
    };
    let sent = 0;
    const outbox = createMessageOutbox({
      session,
      storage: store.port,
      drafts: { restore: async () => "restored" },
      dispatch: async () => {
        sent++;
        return { messageId: "message", threadId: "thr_acknowledged" };
      },
    });
    const pending = outbox.enqueue(command("old-login"));
    await vi.advanceTimersByTimeAsync(0);
    session.change({
      scope: {
        ...session.connection.getSnapshot().scope!,
        loginId: clientLoginId("another-login"),
      },
      epoch: 2,
    });
    persist();
    await pending;
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toBe(0);
    expect(outbox.getSnapshot().messages).toEqual([]);
    outbox.dispose();
  });
  it("moves a waiting message to the draft whole, and lets go of it only once the draft holds it", async () => {
    vi.useFakeTimers();
    const session = controlledClientSession(),
      store = storage();
    session.change({ phase: "recovering" });
    const restored: StoredMessage[] = [];
    let draftWrite: { resolve: () => void; reject: (error: Error) => void } | null = null;
    const sent: string[] = [];
    const outbox = createMessageOutbox({
      session,
      storage: store.port,
      drafts: {
        restore: (_scope, entry) =>
          new Promise((resolve, reject) => {
            draftWrite = {
              resolve: () => {
                restored.push(entry);
                resolve("restored");
              },
              reject,
            };
          }),
      },
      dispatch: async (cmd) => {
        sent.push(cmd.idempotencyKey);
        return { messageId: `server-${cmd.idempotencyKey}`, threadId: "thr_acknowledged" };
      },
    });
    const quoted = { ...command("quoted"), quotedMessageId: quotedId };
    await outbox.enqueue(quoted, { localAttachmentUris: ["file:///copy"] });
    await outbox.enqueue(command("later"));
    // A draft write that fails leaves the message queued, as it was.
    const failed = outbox.restoreDraft("quoted");
    const failure = expect(failed).rejects.toThrow("disk full");
    await vi.advanceTimersByTimeAsync(0);
    draftWrite!.reject(new Error("disk full"));
    await failure;
    expect(outbox.getSnapshot().messages.map((row) => row.localId)).toEqual(["quoted", "later"]);
    // The connection returns while the draft is being written: nothing goes.
    const edit = outbox.restoreDraft("quoted");
    session.change({ phase: "ready", readyRevision: 2 });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual([]);
    expect(outbox.getSnapshot().messages).toHaveLength(2);
    draftWrite!.resolve();
    await expect(edit).resolves.toBe("restored");
    expect(restored[0]).toMatchObject({
      command: { quotedMessageId: quotedId },
      localAttachmentUris: ["file:///copy"],
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual(["later"]);
    expect(await store.port.load(session.connection.getSnapshot().scope!)).toEqual([]);
    outbox.dispose();
  });
  it("leaves a message whose send began in the queue when Edit arrives too late", async () => {
    vi.useFakeTimers();
    const session = controlledClientSession(),
      store = storage();
    let lose!: () => void;
    const restore = vi.fn(async () => "restored" as const);
    const outbox = createMessageOutbox({
      session,
      storage: store.port,
      drafts: { restore },
      dispatch: () =>
        new Promise((_resolve, reject) => {
          lose = () => reject(new HostTransportError("timed-out"));
        }),
    });
    await outbox.enqueue(command("in-flight"));
    await vi.advanceTimersByTimeAsync(0);
    expect(outbox.getSnapshot().messages[0]).toMatchObject({ phase: "sending", attempted: true });
    await expect(outbox.restoreDraft("in-flight")).resolves.toBe("sent");
    lose();
    await vi.advanceTimersByTimeAsync(0);
    expect(restore).not.toHaveBeenCalled();
    expect(outbox.getSnapshot().messages).toMatchObject([{ localId: "in-flight" }]);
    outbox.dispose();
  });
  it("sends an unsettled legacy message again under its own key only when asked", async () => {
    vi.useFakeTimers();
    const session = controlledClientSession(),
      store = storage();
    const sent: string[] = [];
    const outbox = createMessageOutbox({
      session,
      storage: store.port,
      legacy: { load: async () => [{ command: command("legacy") }], remove: async () => {} },
      drafts: { restore: async () => "restored" },
      dispatch: async (cmd) => {
        sent.push(cmd.idempotencyKey);
        return { messageId: "existing-server-message", threadId: "thr_acknowledged" };
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual([]);
    await expect(outbox.restoreDraft("legacy")).resolves.toBe("sent");
    await outbox.retry("legacy");
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual(["legacy"]);
    expect(outbox.getSnapshot().messages).toEqual([]);
    outbox.dispose();
  });
  it("keeps a task's projection when only another task's queue changes", async () => {
    vi.useFakeTimers();
    const session = controlledClientSession(),
      store = storage();
    session.change({ phase: "recovering" });
    const outbox = createMessageOutbox({
      session,
      storage: store.port,
      drafts: { restore: async () => "restored" },
      dispatch: async () => ({ messageId: "message", threadId: "thr_acknowledged" }),
    });
    const viewer = createId("user");
    const other = createId("thread");
    const entries: TranscriptEntry[] = [];
    const empty = projectMessageOutbox(outbox.getSnapshot(), threadId, entries, viewer);
    await outbox.enqueue({ ...command("elsewhere"), threadId: other });
    expect(projectMessageOutbox(outbox.getSnapshot(), threadId, entries, viewer)).toBe(empty);
    await outbox.enqueue(command("here"));
    const here = projectMessageOutbox(outbox.getSnapshot(), threadId, entries, viewer);
    await outbox.enqueue({ ...command("elsewhere-2"), threadId: other });
    const after = projectMessageOutbox(outbox.getSnapshot(), threadId, entries, viewer);
    expect(after).not.toBe(here);
    expect(sameTranscript(here, after)).toBe(here);
    outbox.dispose();
  });
  it("honors Don't send while a dispatch claim is still being persisted", async () => {
    vi.useFakeTimers();
    const session = controlledClientSession(),
      store = storage();
    let sent = 0;
    const paused = Promise.withResolvers<void>();
    const claim = store.port.claim;
    store.port.claim = async (...args) => {
      const saved = await claim(...args);
      await paused.promise;
      return saved;
    };
    const outbox = createMessageOutbox({
      session,
      storage: store.port,
      drafts: { restore: async () => "restored" },
      dispatch: async () => {
        sent++;
        return { messageId: "message", threadId: "thr_acknowledged" };
      },
    });
    await outbox.enqueue(command("cancel-before-dispatch"));
    await vi.advanceTimersByTimeAsync(0);
    expect(outbox.getSnapshot().messages[0]?.attempted).toBe(false);
    const cancelled = outbox.discard("cancel-before-dispatch");
    paused.resolve();
    await cancelled;
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toBe(0);
    expect(outbox.getSnapshot().messages).toEqual([]);
    outbox.dispose();
  });
  it("does not discard a send claimed by another window", async () => {
    vi.useFakeTimers();
    const first = controlledClientSession(),
      second = controlledClientSession(),
      store = storage();
    first.change({ phase: "recovering" });
    second.change({ phase: "recovering" });
    let lose!: () => void;
    const sender = createMessageOutbox({
      session: first,
      storage: store.port,
      drafts: { restore: async () => "restored" },
      dispatch: () =>
        new Promise((_resolve, reject) => {
          lose = () => reject(new HostTransportError("unreachable"));
        }),
    });
    await sender.enqueue(command("shared-window"));
    const observer = createMessageOutbox({
      session: second,
      storage: store.port,
      drafts: { restore: async () => "restored" },
      dispatch: async () => {
        throw new Error("The offline window must not dispatch");
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(observer.getSnapshot().messages[0]?.attempted).toBe(false);
    first.change({ phase: "ready", readyRevision: 2 });
    await vi.advanceTimersByTimeAsync(0);
    const discard = observer.discard("shared-window").catch((error) => error);
    lose();
    await vi.advanceTimersByTimeAsync(0);
    expect(await discard).toMatchObject({ failure: { reason: "message-unconfirmed" } });
    expect(await store.port.load(first.connection.getSnapshot().scope!)).toMatchObject([
      { localId: "shared-window", attempted: true },
    ]);
    sender.dispose();
    observer.dispose();
  });
  it.each([true, false])(
    "reconciles event before ack (sender key available: %s)",
    async (includesKey) => {
      vi.useFakeTimers();
      const session = controlledClientSession(),
        store = storage();
      let acknowledge!: (value: OutboxAcknowledgement) => void;
      const outbox = createMessageOutbox({
        session,
        storage: store.port,
        drafts: { restore: async () => "restored" },
        dispatch: () =>
          new Promise((resolve) => {
            acknowledge = resolve;
          }),
      });
      await outbox.enqueue(command("row-key"));
      await vi.advanceTimersByTimeAsync(0);
      const viewer = createId("user");
      const project = (entries: readonly TranscriptEntry[]) =>
        visibleTranscript(
          projectMessageOutbox(outbox.getSnapshot(), threadId, entries, viewer),
          null,
        );
      const pending = project([]);
      expect(groupTranscriptEntries(pending).map((row) => row.key)).toEqual(["row-key"]);
      const local = pending[0]!;
      if (local.kind !== "message") throw new Error("Pending message was not visible");
      const { localDelivery: _local, clientSendKey: _key, ...server } = local;
      const delivered = {
        ...server,
        id: "server-message",
        ...(includesKey ? { clientSendKey: "row-key" } : {}),
      };
      if (includesKey)
        expect(groupTranscriptEntries(project([delivered])).map((row) => row.key)).toEqual([
          "row-key",
        ]);
      acknowledge({ messageId: "server-message", threadId: "thr_acknowledged" });
      await vi.advanceTimersByTimeAsync(0);
      const final = groupTranscriptEntries(project([delivered]));
      expect(final).toMatchObject([{ kind: "message", key: "row-key" }]);
      expect(final).toHaveLength(1);
      expect(delivered).not.toHaveProperty("localDelivery");
      outbox.dispose();
    },
  );
});

it("keeps a stream-first queued acknowledgement under the same key and ahead of newer local work", () => {
  const viewer = createId("user");
  const state = {
    acknowledged: new Map<string, string>(),
    started: new Map(),
    issue: null,
    loading: false,
    messages: ["first", "second"].map((key, order): StoredMessage => ({
      command: command(key),
      localId: key,
      order,
      createdAt: new Date().toISOString(),
      phase: "waiting",
      attempted: false,
    })),
  };
  const place = (entries: readonly TranscriptEntry[]) =>
    splitLocalMessages(projectMessageOutbox(state, threadId, entries, viewer), true);
  const local = place([]);
  expect(waitingMessageRows([], local.afterQueue)).toMatchObject([
    { key: "first" },
    { key: "second" },
  ]);
  const { localDelivery: _local, ...pending } = local.afterQueue[0]!;
  const acknowledged = { ...pending, id: "message-id", queuePending: true as const };
  const afterEvent = place([acknowledged]);
  expect(afterEvent.transcript).toEqual([]);
  expect(waitingMessageRows([], afterEvent.afterQueue)).toMatchObject([
    { key: "first", entry: { id: "message-id" } },
    { key: "second", entry: { id: "second" } },
  ]);
});

it("surfaces a full legacy queue and imports the remainder when a slot is freed", async () => {
  vi.useFakeTimers();
  const session = controlledClientSession();
  session.change({ phase: "recovering" });
  const legacy = new Map(
    Array.from({ length: 49 }, (_, index) => {
      const cmd = { ...command(`legacy-${index}`), threadId: createId("thread") };
      return [cmd.idempotencyKey, { command: cmd }];
    }),
  );
  const outbox = createMessageOutbox({
    session,
    storage: storage().port,
    drafts: { restore: async () => "restored" },
    dispatch: async () => {
      throw new Error("Never dispatch a legacy record automatically");
    },
    legacy: {
      load: async () => [...legacy.values()],
      remove: async (_scope, id) => {
        legacy.delete(id);
      },
    },
  });
  try {
    await vi.advanceTimersByTimeAsync(0);
    // The Home hasn't said yet who this is.
    expect(outbox.getSnapshot()).toMatchObject({ loading: true, issue: null });
    expect(outbox.getSnapshot().messages).toHaveLength(48);
    expect(legacy.size).toBe(1);
    outbox.observe([{ id: "existing-message", clientSendKey: "legacy-0" }]);
    // Ready is enough, whether or not the connection counts it.
    session.change({ phase: "ready" });
    await vi.advanceTimersByTimeAsync(0);
    expect(outbox.getSnapshot().messages).toHaveLength(48);
    expect(outbox.getSnapshot().messages.some((row) => row.localId === "legacy-48")).toBe(true);
    expect(legacy.size).toBe(0);
    expect(outbox.getSnapshot().loading).toBe(false);
    // Read once, it stays so while the connection is lost.
    session.change({ phase: "recovering", visibility: "background" });
    session.change({ visibility: "foreground" });
    await vi.advanceTimersByTimeAsync(0);
    expect(outbox.getSnapshot().loading).toBe(false);
  } finally {
    outbox.dispose();
  }
});

it("delivers an older fallback head before draining a full current queue", async () => {
  vi.useFakeTimers();
  const session = controlledClientSession();
  const scope = session.connection.getSnapshot().scope!;
  const records = new Map<string, string>();
  const port = createMessageOutboxStorage({
    read: async (key) => records.get(key) ?? null,
    write: async (key, value) => void records.set(key, value),
    remove: async (key) => void records.delete(key),
  });
  const row = (key: string, order: number): StoredMessage => ({
    localId: key,
    command: command(key),
    order,
    phase: "waiting",
    attempted: false,
    createdAt: new Date().toISOString(),
  });
  for (let i = 1; i <= 20; i++) await port.put(scope, row(`new-${i}`, i));
  let fallback = [row("older", 0)];
  const ack = Promise.withResolvers<OutboxAcknowledgement>();
  const dispatch = vi.fn(() => ack.promise);
  const outbox = createMessageOutbox({
    session,
    storage: port,
    dispatch,
    drafts: { restore: async () => "restored" },
    legacy: {
      load: async () => fallback,
      remove: async () => {
        fallback = [];
      },
    },
  });
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(command("older"), scope);
  } finally {
    outbox.dispose();
    ack.resolve({ messageId: "delivered", threadId: "thr_acknowledged" });
  }
});

it("reclaims absent migration receipts while enforcing the active queue byte limit", async () => {
  const scope = controlledClientSession().connection.getSnapshot().scope!;
  const row = (id: string, text: string, more = ""): StoredMessage => ({
    localId: id,
    phase: "waiting",
    attempted: false,
    order: 1,
    createdAt: new Date().toISOString(),
    command: {
      ...command(id),
      threadId: createId("thread"),
      content: [{ type: "text", text }, ...(more ? [{ type: "text" as const, text: more }] : [])],
    },
  });
  const receipts = Array.from({ length: 390 }, (_, index) => String(index).padStart(255, "0"));
  const first = "x".repeat(245_000);
  const more = "y".repeat(110_000);
  let record = JSON.stringify({
    version: 1,
    scope: clientScopeKey(scope),
    entries: Array.from({ length: 29 }, (_, index) => row(`large-${index}`, first, more)),
    migrated: receipts,
  });
  const storage = createMessageOutboxStorage({
    read: async () => record,
    write: async (_key, value) => {
      record = value;
    },
    remove: async () => {
      record = "";
    },
  });
  const session = controlledClientSession();
  session.change({ phase: "recovering" });
  const outbox = createMessageOutbox({
    session,
    storage,
    drafts: { restore: async () => "restored" },
    dispatch: async () => {
      throw new Error("Offline");
    },
    legacy: { load: async () => [], remove: async () => {} },
  });
  try {
    const fits = row("fits", "a".repeat(160_000));
    await outbox.enqueue(fits.command);
    expect(JSON.parse(record).migrated ?? []).toEqual([]);
    expect(await storage.load(scope)).toHaveLength(30);
    await expect(outbox.enqueue(row("too-large", "b".repeat(40_000)).command)).rejects.toThrow();
    expect(await storage.load(scope)).toHaveLength(30);
  } finally {
    outbox.dispose();
  }
});

describe("durable outbox interleavings", () => {
  it("never dispatches an edited message after cleanup fails, including after reopen", async () => {
    vi.useFakeTimers();
    const session = controlledClientSession();
    session.change({ phase: "recovering" });
    const store = storage();
    store.refuseRemoval(true);
    const restore = vi.fn(async () => "restored" as const);
    const dispatch = vi.fn(async () => ({ messageId: "delivered", threadId: "thr_acknowledged" }));
    const options = { session, storage: store.port, drafts: { restore }, dispatch };
    let outbox = createMessageOutbox(options);
    try {
      await outbox.enqueue(command("edit-before-cleanup"));
      store.refuse(true);
      await expect(outbox.restoreDraft("edit-before-cleanup")).rejects.toThrow("disk unavailable");
      expect(restore).not.toHaveBeenCalled();
      expect(outbox.getSnapshot().messages[0]?.phase).toBe("waiting");
      store.refuse(false);
      await expect(outbox.restoreDraft("edit-before-cleanup")).rejects.toThrow("disk full");
      expect(restore).toHaveBeenCalledOnce();
      outbox.dispose();
      store.refuseRemoval(false);
      outbox = createMessageOutbox(options);
      session.change({ phase: "ready", readyRevision: 2 });
      await vi.advanceTimersByTimeAsync(0);
      expect(dispatch).not.toHaveBeenCalled();
      await expect(outbox.restoreDraft("edit-before-cleanup")).resolves.toBe("restored");
    } finally {
      outbox.dispose();
    }
  });

  it("does not restore an acknowledged migration when the source survives cleanup and reopen", async () => {
    vi.useFakeTimers();
    const session = controlledClientSession();
    const records = new Map<string, string>();
    const port = {
      read: async (key: string) => records.get(key) ?? null,
      write: async (key: string, value: string) => {
        records.set(key, value);
      },
      remove: async (key: string) => {
        records.delete(key);
      },
    };
    let source = true;
    let cleanupFails = true;
    const dispatch = vi.fn(async () => ({ messageId: "delivered", threadId: "thr_acknowledged" }));
    const options = {
      session,
      storage: createMessageOutboxStorage(port),
      drafts: { restore: async () => "restored" as const },
      dispatch,
      legacy: {
        load: async () => (source ? [{ command: command("surviving-legacy") }] : []),
        remove: async () => {
          if (cleanupFails) throw new Error("legacy disk full");
          source = false;
        },
      },
    };
    let outbox = createMessageOutbox(options);
    try {
      await vi.advanceTimersByTimeAsync(0);
      await outbox.retry("surviving-legacy");
      await vi.advanceTimersByTimeAsync(0);
      expect(dispatch).toHaveBeenCalledOnce();
      outbox.dispose();
      outbox = createMessageOutbox({ ...options, storage: createMessageOutboxStorage(port) });
      await vi.advanceTimersByTimeAsync(0);
      expect(outbox.getSnapshot().messages).toEqual([]);
      cleanupFails = false;
      outbox.dispose();
      outbox = createMessageOutbox({ ...options, storage: createMessageOutboxStorage(port) });
      await vi.advanceTimersByTimeAsync(0);
      expect(source).toBe(false);
      expect(records.size).toBe(0);
    } finally {
      outbox.dispose();
    }
  });

  it("does not reinsert a settled message when another window presses Send again", async () => {
    vi.useFakeTimers();
    const session = controlledClientSession();
    const store = storage();
    const dispatch = vi.fn(async () => ({ messageId: "delivered", threadId: "thr_acknowledged" }));
    const scope = session.connection.getSnapshot().scope!;
    await store.port.put(scope, {
      command: command("ambiguous"),
      localId: "ambiguous",
      attempted: true,
      createdAt: new Date().toISOString(),
      order: 0,
      phase: "rejected",
      rejection: { code: "unconfirmed" },
    });
    const options = {
      session,
      storage: store.port,
      drafts: { restore: async () => "restored" as const },
      dispatch,
    };
    const first = createMessageOutbox(options);
    const second = createMessageOutbox(options);
    try {
      await vi.advanceTimersByTimeAsync(0);
      await first.retry("ambiguous");
      await vi.advanceTimersByTimeAsync(0);
      expect(dispatch).toHaveBeenCalledOnce();
      await second.retry("ambiguous");
      await vi.advanceTimersByTimeAsync(0);
      expect(dispatch).toHaveBeenCalledOnce();
      expect(second.getSnapshot().messages).toEqual([]);
    } finally {
      first.dispose();
      second.dispose();
    }
  });

  it("keeps the first placement when an uncertain send is replayed after the task changes", async () => {
    vi.useFakeTimers();
    const session = controlledClientSession();
    let idle = true;
    const second = Promise.withResolvers<OutboxAcknowledgement>();
    const dispatch = vi
      .fn(async () => ({ messageId: "accepted", threadId: "thr_acknowledged" }))
      .mockRejectedValueOnce(new HostTransportError("timed-out"))
      .mockImplementationOnce(() => second.promise);
    const outbox = createMessageOutbox({
      session,
      storage: storage().port,
      drafts: { restore: async () => "restored" },
      startsRun: () => idle,
      dispatch,
    });
    try {
      await outbox.enqueue(command("same-placement"));
      await vi.advanceTimersByTimeAsync(0);
      expect(outbox.getSnapshot().messages[0]).toMatchObject({
        phase: "waiting",
        inTranscript: true,
      });
      idle = false;
      await vi.advanceTimersByTimeAsync(500);
      expect(dispatch).toHaveBeenCalledTimes(2);
      expect(outbox.getSnapshot().messages[0]).toMatchObject({
        phase: "sending",
        inTranscript: true,
      });
    } finally {
      outbox.dispose();
      second.resolve({ messageId: "accepted", threadId: "thr_acknowledged" });
    }
  });

  it("keeps a transcript by reference through lease updates and changes to another task", async () => {
    vi.useFakeTimers();
    const session = controlledClientSession();
    session.change({ phase: "recovering" });
    const store = storage();
    let changed!: () => void;
    store.port.subscribe = (listener) => {
      changed = listener;
      return () => {};
    };
    const outbox = createMessageOutbox({
      session,
      storage: store.port,
      drafts: { restore: async () => "restored" },
      dispatch: async () => ({ messageId: "unexpected", threadId: "thr_acknowledged" }),
    });
    try {
      await outbox.enqueue(command("in-view"));
      const scope = session.connection.getSnapshot().scope!;
      const viewer = createId("user");
      const project = () => projectMessageOutbox(outbox.getSnapshot(), threadId, [], viewer);
      const waiting = outbox.getSnapshot().messages[0]!;
      const held = {
        ...waiting,
        attempted: true,
        phase: "sending" as const,
        lease: { id: globalThis.crypto.randomUUID(), expiresAt: Date.now() + 30_000 },
      };
      await store.port.put(scope, held);
      changed();
      await vi.advanceTimersByTimeAsync(0);
      const before = project();
      await store.port.put(scope, {
        ...held,
        lease: { id: globalThis.crypto.randomUUID(), expiresAt: Date.now() + 60_000 },
      });
      await store.port.put(scope, {
        ...waiting,
        localId: "another-task",
        command: { ...command("another-task"), threadId: createId("thread") },
      });
      changed();
      await vi.advanceTimersByTimeAsync(0);
      expect(outbox.getSnapshot().messages).toHaveLength(2);
      expect(sameTranscript(before, project())).toBe(before);
    } finally {
      outbox.dispose();
    }
  });
});

it("loads a start in ~/x beside a reply and keeps its words for editing at send time", async () => {
  vi.useFakeTimers();
  const session = controlledClientSession();
  session.change({ phase: "recovering" });
  const scope = session.connection.getSnapshot().scope!;
  const store = storage();
  const reply: StoredMessage = {
    localId: "reply",
    command: command("reply"),
    createdAt: new Date().toISOString(),
    order: 2,
    attempted: false,
    phase: "waiting",
  };
  await store.port.put(scope, reply);
  const [name, raw] = [...store.records][0]!;
  const start = {
    ...reply,
    localId: "start",
    order: 1,
    command: {
      type: "thread.start",
      folder: "~/x",
      idempotencyKey: "start",
      content: [{ type: "text", text: "keep these words" }],
    },
  };
  const record = JSON.parse(raw);
  record.entries.unshift(start);
  store.records.set(name, JSON.stringify(record));
  expect(await store.port.load(scope)).toEqual([start, reply]);
  expect(await store.port.count!({ only: scope.deploymentId })).toBe(2);
  const sent: string[] = [];
  const restore = vi.fn(async () => "restored" as const);
  const outbox = createMessageOutbox({
    session,
    storage: store.port,
    drafts: { restore },
    dispatch: async (cmd) => {
      sent.push(cmd.idempotencyKey);
      return { messageId: createId("message"), threadId };
    },
  });
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(outbox.getSnapshot().messages.map((row) => row.phase)).toEqual(["waiting", "waiting"]);
    session.change({ phase: "ready", readyRevision: 2 });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual(["reply"]);
    expect(outbox.getSnapshot().messages).toMatchObject([
      { command: start.command, phase: "rejected", rejection: { reason: "thread-folder-path" } },
    ]);
    expect(presentMessageDelivery(outbox.getSnapshot().messages[0]?.rejection)).toContain(
      "choose a folder inside Agent home",
    );
    await outbox.restoreDraft("start");
    expect(restore).toHaveBeenCalledOnce();
    expect(await store.port.load(scope)).toEqual([]);
  } finally {
    outbox.dispose();
  }
});

it("removes only the messages as counted, leaving an edit and a draft being restored", async () => {
  const scope = controlledClientSession().connection.getSnapshot().scope!;
  const { port } = storage();
  const place = { only: scope.deploymentId };
  const row = (key: string, order: number): StoredMessage => ({
    localId: key,
    command: command(key),
    createdAt: new Date().toISOString(),
    order,
    phase: "waiting",
    attempted: false,
    localAttachmentUris: [`file:///private/${key}`],
  });
  const first = row("first", 1);
  const next = row("next", 2);
  const restoring = { ...row("restoring", 3), phase: "restoring" as const };
  for (const entry of [first, next, restoring]) await port.put(scope, entry);
  expect(await port.count!(place)).toBe(2);
  const review = await port.review?.(place);
  const edited = {
    ...next,
    command: { ...command("next"), content: [{ type: "text" as const, text: "new words" }] },
  };
  await port.put(scope, edited);
  expect(await port.clear!(place, review)).toEqual([
    { scope, command: first.command, localAttachmentUris: first.localAttachmentUris },
  ]);
  expect(await port.load(scope)).toEqual([edited, restoring]);
});

it("leaves waiting messages and their files alone without a review", async () => {
  const scope = controlledClientSession().connection.getSnapshot().scope!;
  const { port } = storage();
  const saved = await port.put(scope, {
    localId: "reading",
    command: command("reading"),
    createdAt: new Date().toISOString(),
    order: 1,
    phase: "waiting",
    attempted: false,
    localAttachmentUris: ["file:///private/reading"],
  });
  const place = { only: scope.deploymentId };
  expect(await port.count!(place)).toBe(1);
  expect.soft(await port.clear!(place)).toEqual([]);
  expect(await port.load(scope)).toEqual([saved]);
});
