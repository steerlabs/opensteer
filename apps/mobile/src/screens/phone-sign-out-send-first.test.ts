import {
  createMessageOutboxStorage,
  disposeMessageOutbox,
  HostClientRequestError,
  hostMessageOutbox,
  initializeMessageOutbox,
} from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import { DeploymentIdSchema } from "@opensteer/core";
import { beforeEach, expect, it, vi } from "vitest";
import type { UnsentCounts } from "../client/mobile-client.js";

const alert = vi.hoisted(() => vi.fn());
vi.mock("react-native", () => ({ Alert: { alert }, Platform: { OS: "ios" } }));

const { confirmPhoneLeaves, signOutOfAccount } = await import("./phone-sign-out.js");

const depA = DeploymentIdSchema.parse("dep_0192f4a1-1111-4000-8000-000000000001");
const depManual = DeploymentIdSchema.parse("dep_0192f4a1-4444-4000-8000-000000000004");

type Button = { onPress?: () => void; style?: string; text: string };

async function makeHostWithOutbox() {
  const host = new MockHostClient({ latencyMs: 0 });
  await host.load();
  await vi.waitFor(() => expect(host.connection.getSnapshot().phase).toBe("ready"));
  const records = new Map<string, string>();
  initializeMessageOutbox(host, {
    storage: createMessageOutboxStorage({
      read: async (key) => records.get(key) ?? null,
      write: async (key, value) => void records.set(key, value),
      remove: async (key) => void records.delete(key),
      keys: async () => [...records.keys()],
    }),
    drafts: { restore: async () => "restored" },
  });
  const outbox = hostMessageOutbox(host)!;
  await vi.waitFor(() => expect(outbox.getSnapshot().loading).toBe(false));
  return { host, outbox };
}

beforeEach(() => {
  alert.mockReset();
});

it("names messages and drafts together, omits draft wording when empty, and keeps general wording when unknown", () => {
  let counts: UnsentCounts = { messages: 0, drafts: null };
  const mockClient = {
    accountSignOutRemoves: () => null,
    countUnsent: () => counts,
    getSnapshot: () => ({
      rows: [],
      selection: { deploymentId: depA, hostClient: null, session: null, status: "ready" },
    }),
    signOutAccount: vi.fn(async () => undefined),
  };

  // Unknown draft count keeps the general warning line.
  signOutOfAccount(
    { client: mockClient as never, notifications: null, cloudIds: new Set() },
    vi.fn(),
  );
  expect(alert).toHaveBeenCalledTimes(1);
  expect((alert.mock.calls[0] as [string, string])[1]).toContain(
    "You may lose unsent drafts and their attachments on this iPhone.",
  );

  // Known 0 messages and 0 drafts omits draft wording and skips the prompt when nothing else goes.
  alert.mockClear();
  counts = { messages: 0, drafts: 0 };
  const ran = vi.fn();
  signOutOfAccount({ client: mockClient as never, notifications: null, cloudIds: new Set() }, ran);
  expect(alert).not.toHaveBeenCalled();
  expect(ran).toHaveBeenCalledTimes(1);

  // Known 2 messages and 1 draft names both and omits the general warning line.
  counts = { messages: 2, drafts: 1 };
  signOutOfAccount(
    { client: mockClient as never, notifications: null, cloudIds: new Set() },
    vi.fn(),
  );
  expect(alert).toHaveBeenCalledTimes(1);
  const accountDetail = (alert.mock.calls[0] as [string, string])[1];
  expect(accountDetail).toContain("2 messages and 1 draft haven't been sent yet.");
  expect(accountDetail).not.toContain("You may lose unsent drafts");

  alert.mockClear();
  confirmPhoneLeaves(
    { name: "Studio", phone: null, agents: null, client: mockClient as never, deploymentId: depA },
    vi.fn(),
  );
  const leaveDetail = (alert.mock.calls[0] as [string, string])[1];
  expect(leaveDetail).toContain("2 messages and 1 draft haven't been sent yet.");
  expect(leaveDetail).not.toContain("You may lose unsent drafts");
});

it("asks the outbox to send waiting messages when Send first is pressed online without signing out", async () => {
  const { host, outbox } = await makeHostWithOutbox();
  try {
    const threadId = host.getSnapshot().threads[0]!.id;
    const dispatch = vi.spyOn(host, "dispatch").mockRejectedValue(
      new HostClientRequestError({
        code: "unavailable",
        message: "Temporarily busy",
        retryable: true,
        status: 503,
      }),
    );
    await outbox.enqueue({
      type: "thread.sendMessage",
      threadId,
      content: [{ type: "text", text: "Waiting 1" }],
      delivery: "queue",
      idempotencyKey: "phone-sf-1",
    });
    await outbox.enqueue({
      type: "thread.sendMessage",
      threadId,
      content: [{ type: "text", text: "Waiting 2" }],
      delivery: "queue",
      idempotencyKey: "phone-sf-2",
    });
    await vi.waitFor(() => {
      expect(dispatch).toHaveBeenCalled();
      expect(outbox.getSnapshot().messages).toHaveLength(2);
      expect(outbox.getSnapshot().messages.every((message) => message.phase === "waiting")).toBe(
        true,
      );
    });
    dispatch.mockRestore();
    const retry = vi.spyOn(outbox, "retry");
    const run = vi.fn();

    const mockClient = {
      accountSignOutRemoves: () => null,
      // A third one waits for an Opensteer that isn't open now.
      countUnsent: () => ({ messages: 3, drafts: 0 }),
      getSnapshot: () => ({
        rows: [],
        selection: { deploymentId: depA, hostClient: host, session: null, status: "ready" },
      }),
      signOutAccount: vi.fn(async () => undefined),
    };
    signOutOfAccount(
      { client: mockClient as never, notifications: null, cloudIds: new Set() },
      run,
    );
    expect(alert).toHaveBeenCalledTimes(1);
    const [, , buttons] = alert.mock.calls[0] as [string, string, Button[]];
    expect(buttons.map((button) => button.text)).toEqual(["Cancel", "Send first", "Sign out"]);
    expect((alert.mock.calls[0] as [string, string])[1]).toContain(
      "3 messages haven't been sent yet. 1 message is waiting for another Opensteer.",
    );

    buttons[1]!.onPress?.();
    await vi.waitFor(() => expect(outbox.getSnapshot().messages).toEqual([]));
    expect(retry).toHaveBeenCalledTimes(2);
    expect(run).not.toHaveBeenCalled();
    expect(alert).toHaveBeenCalledTimes(1);
  } finally {
    disposeMessageOutbox(host);
    host.dispose();
  }
});

it("says it could not send and signs nobody out when Send first is pressed with no connection", async () => {
  const { host, outbox } = await makeHostWithOutbox();
  try {
    const threadId = host.getSnapshot().threads[0]!.id;
    host.goOffline();
    host.connection.stop();
    await outbox.enqueue({
      type: "thread.sendMessage",
      threadId,
      content: [{ type: "text", text: "Offline waiting" }],
      delivery: "queue",
      idempotencyKey: "phone-offline-1",
    });
    const onSignOut = vi.fn();
    const mockClient = {
      accountSignOutRemoves: () => null,
      countUnsent: () => ({ messages: 1, drafts: 0 }),
      getSnapshot: () => ({
        rows: [],
        selection: { deploymentId: depA, hostClient: host, session: null, status: "ready" },
      }),
      signOutAccount: vi.fn(async () => undefined),
    };
    confirmPhoneLeaves(
      {
        name: "Studio",
        phone: null,
        agents: null,
        client: mockClient as never,
        deploymentId: depA,
      },
      onSignOut,
    );
    const [, , buttons] = alert.mock.calls[0] as [string, string, Button[]];
    expect(buttons.map((button) => button.text)).toEqual(["Cancel", "Send first", "Sign out"]);

    buttons[1]!.onPress?.();
    expect(alert).toHaveBeenCalledTimes(2);
    const [failTitle, failDetail] = alert.mock.calls[1] as [string, string];
    expect(failTitle).toBe("Couldn’t send");
    expect(failDetail).toContain("Your messages couldn’t be sent right now.");
    expect(onSignOut).not.toHaveBeenCalled();
    expect(outbox.getSnapshot().messages).toHaveLength(1);
  } finally {
    disposeMessageOutbox(host);
    host.dispose();
  }
});

it("offers Send first for a message whose delivery was unclear", async () => {
  const { host, outbox } = await makeHostWithOutbox();
  try {
    const unclear = {
      localId: "unclear-1",
      phase: "rejected",
      rejection: { code: "unconfirmed" },
    };
    const refused = { localId: "refused-1", phase: "rejected", rejection: { code: "conflict" } };
    vi.spyOn(outbox, "getSnapshot").mockReturnValue({
      ...outbox.getSnapshot(),
      messages: [unclear, refused],
    } as never);
    const retry = vi.spyOn(outbox, "retry").mockResolvedValue("retried");
    const reconnect = vi.spyOn(host.connection, "retry");
    const mockClient = {
      accountSignOutRemoves: () => null,
      countUnsent: () => ({ messages: 2, drafts: 0 }),
      getSnapshot: () => ({
        rows: [],
        selection: { deploymentId: depA, hostClient: host, session: null, status: "ready" },
      }),
      signOutAccount: vi.fn(async () => undefined),
    };
    signOutOfAccount(
      { client: mockClient as never, notifications: null, cloudIds: new Set() },
      vi.fn(),
    );
    const [, detail, buttons] = alert.mock.calls[0] as [string, string, Button[]];
    expect(detail).toContain("2 messages haven't been sent yet.");
    expect(detail).not.toContain("another Opensteer");
    buttons.find(({ text }) => text === "Send first")!.onPress?.();
    expect(reconnect).toHaveBeenCalledOnce();
    expect(retry.mock.calls).toEqual([["unclear-1"]]);
  } finally {
    vi.restoreAllMocks();
    disposeMessageOutbox(host);
    host.dispose();
  }
});

it("does not offer Send first for a manual Opensteer kept across account sign-out", async () => {
  const { host, outbox } = await makeHostWithOutbox();
  try {
    const threadId = host.getSnapshot().threads[0]!.id;
    host.goOffline();
    host.connection.stop();
    await outbox.enqueue({
      type: "thread.sendMessage",
      threadId,
      content: [{ type: "text", text: "Manual Opensteer message" }],
      delivery: "queue",
      idempotencyKey: "phone-manual-1",
    });

    const mockClient = {
      accountSignOutRemoves: () => null,
      countUnsent: vi.fn(async () => ({
        messages: 1,
        drafts: 0,
        keptDeployments: new Set([depManual]),
      })),
      getSnapshot: () => ({
        rows: [],
        selection: { deploymentId: depManual, hostClient: host, session: null, status: "ready" },
      }),
      signOutAccount: vi.fn(async () => undefined),
    };
    signOutOfAccount(
      { client: mockClient as never, notifications: null, cloudIds: new Set() },
      vi.fn(),
    );
    await vi.waitFor(() => expect(alert).toHaveBeenCalledTimes(1));
    const [, detail, buttons] = alert.mock.calls[0] as [string, string, Button[]];
    expect(detail).toContain("1 message hasn't been sent yet.");
    expect(buttons.map((button) => button.text)).toEqual(["Cancel", "Sign out"]);
  } finally {
    disposeMessageOutbox(host);
    host.dispose();
  }
});

it("ignores a second tap on Sign out while the unsent count is still being read", async () => {
  const pending = Promise.withResolvers<UnsentCounts>();
  const mockClient = {
    accountSignOutRemoves: () => null,
    countUnsent: vi.fn(() => pending.promise),
    getSnapshot: () => ({
      rows: [],
      selection: { deploymentId: depA, hostClient: null, session: null, status: "ready" },
    }),
    signOutAccount: vi.fn(async () => undefined),
  };

  signOutOfAccount(
    { client: mockClient as never, notifications: null, cloudIds: new Set() },
    vi.fn(),
  );
  signOutOfAccount(
    { client: mockClient as never, notifications: null, cloudIds: new Set() },
    vi.fn(),
  );
  expect(mockClient.countUnsent).toHaveBeenCalledTimes(1);

  pending.resolve({ messages: 1, drafts: 0 });
  await vi.waitFor(() => expect(alert).toHaveBeenCalledTimes(1));
  expect(alert).toHaveBeenCalledTimes(1);
});
