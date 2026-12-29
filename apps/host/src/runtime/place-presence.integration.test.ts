import { createId, everythingAgentGrant, TabIdSchema } from "@opensteer/core";
import { AgentConnectionStore } from "@opensteer/database";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { openRealtime } from "./machine-access-protocol.test-support.js";
import { startPrivateMachineHost, waitForCondition } from "./private-machine-host.test-support.js";

// These need a PostgreSQL test database, which `pnpm test:integration` provides.
const integration = process.env.OPENSTEER_TEST_DATABASE_URL ? describe : describe.skip;

type Frame = Record<string, unknown> & {
  readonly type?: string;
  readonly activity?: { readonly tabId: string; readonly seq: number; readonly expiresAt: number };
};

/**
 * A client forgets presence when its socket drops; the Home tells it again, unchanged, as the
 * owner's next socket attaches, and never once it ended.
 */
integration("presence told again as a socket attaches", () => {
  const close: (() => Promise<unknown>)[] = [];
  let host: Awaited<ReturnType<typeof startPrivateMachineHost>>;
  beforeAll(async () => {
    const database = await cloneTestDatabase("host");
    close.unshift(async () => database.drop?.());
    host = await startPrivateMachineHost(database.url, { logger: false });
    close.unshift(() => host.close());
  }, 120_000);
  afterAll(async () => {
    for (const step of close) await step().catch(() => undefined);
  }, 120_000);

  const presenceOf = (messages: readonly Record<string, unknown>[], tabId: string) =>
    (messages as Frame[]).filter(
      (message) => message.type === "host.place-activity" && message.activity?.tabId === tabId,
    );

  it("tells the browsers that an agent's grant changed", async () => {
    const forget = vi.spyOn(host.runtime.browser, "forgetCookieConsents");
    await new AgentConnectionStore(host.store.database).create({
      userId: host.ownerId,
      label: "Agent",
      clientName: "Agent",
      accessMode: "full-access",
      resource: "http://127.0.0.1/mcp",
      grant: everythingAgentGrant,
    });
    await waitForCondition(async () => forget.mock.calls.length > 0);
  });

  it("re-tells unexpired presence with its own sequence and expiry, and not once it ended", async () => {
    const owner = await openRealtime(host, host.ownerHeaders, ["browser-profile"]);
    close.unshift(() => owner.close());
    const tabId = TabIdSchema.parse("tab_window_presence");
    const presence = {
      ownerId: host.ownerId,
      threadId: createId("thread"),
      runId: createId("run"),
      generation: 1,
      tabId,
      title: "Groceries",
      at: Date.now(),
    };
    host.runtime.browser.noteTabActivity({ ...presence, ended: false });
    await waitForCondition(async () => presenceOf(owner.messages, tabId).length > 0);
    const [told] = presenceOf(owner.messages, tabId);

    // A socket attaching now hears the same record: same sequence, same expiry.
    const later = await openRealtime(host, host.ownerHeaders, ["browser-profile"]);
    close.unshift(() => later.close());
    await waitForCondition(async () => presenceOf(later.messages, tabId).length > 0);
    expect(presenceOf(later.messages, tabId)).toEqual([told]);

    // Ended: a socket attaching after hears nothing of it.
    host.runtime.browser.noteTabActivity({ ...presence, at: Date.now(), ended: true });
    await waitForCondition(async () =>
      owner.messages.some(
        (message) => message.type === "host.place-activity-cleared" && message.tabId === tabId,
      ),
    );
    const after = await openRealtime(host, host.ownerHeaders, ["browser-profile"]);
    close.unshift(() => after.close());
    await waitForCondition(async () =>
      after.messages.some((message) => message.type === "host.synchronized"),
    );
    expect(presenceOf(after.messages, tabId)).toEqual([]);
  }, 60_000);
});
