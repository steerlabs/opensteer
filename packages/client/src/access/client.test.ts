import { reviewedForTest } from "../test-support/reviewed-request.js";
import { MockPersonalHost } from "../mock/mock-personal-host.js";
import { allTools, decodePresenceProof, presenceHeader, readOnlyTools } from "@opensteer/core";
import { AccessViewSchema } from "@opensteer/protocol";
import { describe, expect, it, vi, afterEach } from "vitest";
import { commandApproval, commandDecline } from "../host/command-request.js";
import { HttpHostClient } from "../host/host-session-client.js";
import { presenceSubject, presenceReason } from "../host/presence.js";
import { MockHostClient } from "../mock/mock-host-client.js";
import {
  accessCopy,
  accessRead,
  accessRequestView,
  appPickerView,
  readAppPage,
  deviceAccessView,
  pluginRulesView,
  saveAccess,
  type AccessChange,
} from "./index.js";

const hosts: MockHostClient[] = [];
function create() {
  const client = new MockHostClient({ latencyMs: 0, accessAsks: "seeded" });
  hosts.push(client);
  return client;
}
afterEach(() => {
  for (const host of hosts.splice(0)) host.dispose();
});
const requestOf = (client: MockHostClient) =>
  client
    .getSnapshot()
    .waitingRequests.find(
      ({ request }) => request.command?.type === "access.set" && request.originatingConnectionId,
    )?.request;

describe("access in the Home client", () => {
  it("retries the same HTTP access change through the existing presence path", async () => {
    const mock = create();
    await mock.load();
    const transport = new MockPersonalHost(mock);
    const proof = { issuedAt: "2026-12-07T10:00:00.000Z", signature: "s".repeat(86) };
    const presence = vi.fn(async () => proof);
    const sent: string[] = [];
    const http = new HttpHostClient({
      baseUrl: "http://mock-host",
      presence,
      webSocketFactory: transport.connect,
      fetch: async (input, init) => {
        if (typeof init?.body === "string" && JSON.parse(init.body).type === "access.set") {
          sent.push(init.body);
          const header = new Headers(init.headers).get(presenceHeader);
          if (!header)
            return Response.json(
              {
                ok: false,
                error: {
                  code: "forbidden",
                  reason: "presence-required",
                  message: "Confirm",
                  retryable: false,
                },
              },
              { status: 403 },
            );
          expect(decodePresenceProof(header)).toEqual(proof);
        }
        return transport.fetch(input, init);
      },
    });
    try {
      await http.load();
      const view = await http.getAccess();
      const target = pluginRulesView(view.plugins[0]!).sources[0]!;
      await expect(saveAccess(http, view, target.change("allow"))).resolves.toMatchObject({
        outcome: "saved",
      });
      expect(presence).toHaveBeenCalledWith(
        expect.objectContaining({ command: "access.set", reason: accessCopy.confirmPlugin }),
      );
      expect(sent).toHaveLength(2);
      expect(sent[1]).toBe(sent[0]);
    } finally {
      http.dispose();
    }
  });
  it("loads the scene and refreshes on device, plugin and connection announcements", async () => {
    const client = create();
    await client.load();
    const read = accessRead(client);
    expect(accessRead(client)).toBe(read);
    const stop = read.subscribe(() => {});
    try {
      await read.refresh();
      const get = () => read.getSnapshot().data!;
      const view = AccessViewSchema.parse(get());
      for (const device of view.devices)
        expect(client.getSnapshot().machines.find((m) => m.id === device.deviceId)?.name).toBe(
          device.name,
        );
      const device = view.devices[1]!;
      expect(deviceAccessView(view, device).title).toBe("Alex's MacBook Pro");
      const deviceChange = { kind: "device", access: "none", deviceId: device.deviceId } as const;
      await client.dispatch({ type: "access.set", change: deviceChange, idempotencyKey: "device" });
      await vi.waitFor(() => expect(get().devices[1]?.access).toBe("none"));
      const stale = await saveAccess(client, view, { ...deviceChange, access: "ask" });
      expect(stale).toMatchObject({ outcome: "conflict", message: accessCopy.conflict });
      expect(get().devices[1]?.access).toBe("none");
      const linear = view.plugins.find((p) => p.name === "Linear")!;
      await client.dispatch({
        type: "access.set",
        change: pluginRulesView(linear).sources[0]!.change("refuse"),
        idempotencyKey: "plugin",
      });
      await vi.waitFor(() =>
        expect(get().plugins.find((p) => p.name === "Linear")?.sources[0]?.decision).toBe("refuse"),
      );
      const codex = view.devices[0]!.agents.find((a) => a.everything)!;
      await client.dispatch({
        type: "connection.update",
        connectionId: codex.connectionId,
        expectedRevision: 1,
        label: "Code",
        idempotencyKey: "agent",
      });
      await vi.waitFor(() => expect(get().devices[0]!.agents.map((a) => a.name)).toContain("Code"));
    } finally {
      stop();
    }
  });
  it("pages and searches the installed apps, and keeps choices while a device is off", async () => {
    const client = create();
    const view = await client.getAccess();
    const mac = view.devices[0]!;
    const page = (offset: number, query = "") => readAppPage(client, mac, query, offset);
    const first = await page(0),
      second = await page(50),
      last = await page(100);
    expect(appPickerView(mac, first).nextOffset).toBe(50);
    expect(appPickerView(mac, last, "", 100).nextOffset).toBeNull();
    expect(first.total).toBeGreaterThan(100);
    expect(first.total).toBeLessThan(121);
    expect(
      new Set([...first.apps, ...second.apps, ...last.apps].map((a) => a.identity.displayName))
        .size,
    ).toBe(first.total);
    const picker = appPickerView(mac, await page(0, "sLaCk"));
    expect(picker.rows).toMatchObject([{ title: "Slack", decision: "allow" }]);
    const result = await saveAccess(client, view, picker.rows[0]!.change("ask"));
    expect(result).toMatchObject({ decision: "ask", outcome: "saved", message: null });
    expect((await client.getAccess()).devices[0]!.apps!.set.map((a) => a.app.displayName)).toEqual([
      "Notes",
      "Calendar",
      "Slack",
    ]);
    const deviceId = view.devices[1]!.deviceId;
    await client.setAccess({
      kind: "files",
      deviceId,
      rule: "selected",
      folders: [{ mode: "read", path: "/Users/tim" }],
    });
    await client.setAccess({ kind: "device", deviceId, access: "none" });
    expect((await client.getAccess()).devices[1]!.files!.rule).toBe("refuse");
    await client.setAccess({ kind: "device", deviceId, access: "ask" });
    expect((await client.getAccess()).devices[1]!.files).toMatchObject({
      rule: "selected",
      folders: [{ mode: "read", path: "/Users/tim" }],
    });
    const messages = (from: typeof view) => from.plugins.find((p) => p.name === "Messages")!;
    const [onMac, onLaptop] = pluginRulesView(messages(view)).sources;
    await client.setAccess(onMac!.change("refuse"));
    await client.setAccess(onLaptop!.change("refuse"));
    await client.setAccess({ kind: "device", deviceId: mac.deviceId, access: "ask", reset: true });
    const reset = await client.getAccess();
    expect(reset.devices[0]).toMatchObject({
      changed: 0,
      apps: { rule: "ask", set: [] },
      files: { rule: "allow" },
    });
    // What was chosen for its plugins goes too; another computer's stays.
    expect(messages(reset).sources).toMatchObject([
      { own: null, decision: "ask" },
      { own: "refuse", decision: "refuse" },
    ]);
  });
  it.each(["approve", "decline", "settings"])(
    "settles the pending Calendar proposal via %s",
    async (action) => {
      const client = create();
      const view = await client.getAccess();
      const request = requestOf(client)!;
      const card = accessRequestView(request, view)!;
      expect(card).toMatchObject({
        title: "Let “Claude Code” use “Calendar” on “Alex's MacBook Pro”?",
        why: "It needs Calendar to look at Thursday’s events.",
        note: "Always allow saves this for next time. It also covers your tasks and “Codex”.",
        approve: "Always allow",
        decline: "Not now",
      });
      const reviewed = reviewedForTest(request);
      const subject = presenceSubject(commandApproval(reviewed), () => request.command!)!;
      expect(subject.type).toBe("access.set");
      expect(presenceReason(subject, () => null)).toBe(accessCopy.confirmPlugin);
      if (action === "approve") await client.dispatch(commandApproval(reviewed));
      if (action === "decline") await client.dispatch(commandDecline(reviewed, "decline"));
      if (action === "settings" && card.target.kind === "plugin")
        await saveAccess(client, view, { ...card.target, rule: "allow" });
      expect(requestOf(client)).toBeUndefined();
      const next = await client.getAccess();
      expect(next.plugins.find((p) => p.name === "Calendar")!.sources[0]!.decision).toBe(
        action === "decline" ? "ask" : "allow",
      );
    },
  );
});

it.each(["approve", "decline", "settings", "refuse"])(
  "settles the task independently of the agent on %s",
  async (action) => {
    const client = create();
    const ask = client
      .getSnapshot()
      .waitingRequests.find(
        ({ request }) => request.originatingThreadId && request.command?.type === "access.set",
      )!.request;
    const view = await client.getAccess();
    const card = accessRequestView(ask, view)!;
    expect(card.title).toBe(
      "Let this task use “Keynote” (com.example.keynote, no team ID) on “Alex's MacBook Pro”?",
    );
    const reviewed = reviewedForTest(ask);
    expect(presenceSubject(commandApproval(reviewed), () => ask.command!)?.type).toBe("access.set");
    if (action === "approve") await client.dispatch(commandApproval(reviewed));
    if (action === "decline") await client.dispatch(commandDecline(reviewed, "decline"));
    if ((action === "settings" || action === "refuse") && card.target.kind === "app")
      await saveAccess(client, view, {
        ...card.target,
        rule: action === "refuse" ? "refuse" : "allow",
      });
    const settled = await client.readRequest(ask.originatingThreadId!, ask.id);
    expect(accessRequestView(settled!, await client.getAccess())).toMatchObject({
      result:
        action === "decline"
          ? accessCopy.declined
          : `Keynote on Alex's MacBook Pro is now set to ${action === "refuse" ? "Don’t allow" : "Allow"}.`,
      approve: null,
      destination: card.destination,
    });
    expect(requestOf(client)).toBeDefined();
  },
);

it("sets a plugin on every computer, and one computer alone afterwards", async () => {
  const client = create();
  const saved = async (change: AccessChange) => {
    await client.setAccess(change);
    const { plugins } = await client.getAccess();
    return plugins.find((p) => p.name === "Messages")!;
  };
  const rules = pluginRulesView(
    (await client.getAccess()).plugins.find((p) => p.name === "Messages")!,
  );
  const [, laptop] = rules.sources;
  const decisions = async (change: AccessChange) =>
    (await saved(change)).sources.map(({ decision }) => decision);
  expect(await decisions(laptop!.change("allow"))).toEqual(["allow", "allow"]);
  expect(await decisions(rules.everyComputer!.change("ask"))).toEqual(["ask", "ask"]);
  expect(await decisions(rules.everyComputer!.change("refuse"))).toEqual(["refuse", "refuse"]);
  // Turning one on again leaves the other off, until every computer is allowed.
  expect(await decisions(laptop!.change("allow"))).toEqual(["refuse", "allow"]);
  expect(await decisions(rules.everyComputer!.change("allow"))).toEqual(["allow", "allow"]);
});

it("gives every computer the tools chosen for them all, and one fewer afterwards", async () => {
  const client = create();
  const messages = async () =>
    (await client.getAccess()).plugins.find((p) => p.name === "Messages")!;
  const { everyComputer, sources } = pluginRulesView(await messages());
  const both = { kind: "selected" as const, names: ["search_messages", "send_message"] };
  const read = { kind: "selected" as const, names: ["search_messages"] };
  await client.setAccess(sources[1]!.changeTools(both));
  await client.setAccess(everyComputer!.changeTools(readOnlyTools));
  expect(await messages()).toMatchObject({
    limit: readOnlyTools,
    sources: [{ tools: readOnlyTools }, { tools: readOnlyTools }],
  });
  await client.setAccess(sources[1]!.changeTools(both));
  expect((await messages()).sources).toMatchObject([{ tools: readOnlyTools }, { tools: read }]);
  await client.setAccess(everyComputer!.changeTools(allTools));
  expect(await messages()).toMatchObject({
    limit: allTools,
    sources: [{ tools: allTools }, { tools: allTools }],
  });
});

it.each([
  ["Don’t allow", { rule: "refuse" }, { own: "refuse", decision: "refuse", tools: allTools }],
  ["read-only tools", { tools: readOnlyTools }, { own: null, tools: readOnlyTools }],
] as const)(
  "starts a plugin on a second Mac with %s, where the first Mac has that",
  async (_name, choice, expected) => {
    const client = create();
    const calendar = async () =>
      (await client.getAccess()).plugins.find((p) => p.name === "Calendar")!;
    const { pluginId, sources } = await calendar();
    expect(sources).toHaveLength(1);
    const { source } = sources[0]!;
    await client.setAccess({ kind: "plugin", pluginId, source, ...choice });
    const { devices } = await client.getAccess();
    const { deviceId } = devices.find(({ main }) => main)!;
    await client.dispatch({
      type: "plugins.server.install",
      pluginId,
      deviceId,
      idempotencyKey: "second-mac",
    });
    expect((await calendar()).sources).toMatchObject([
      expected,
      { ...expected, source: { kind: "device", deviceId } },
    ]);
  },
);

it("judges a plugin's rule on each computer against the plugin, not the computer", async () => {
  const client = create();
  const view = await client.getAccess();
  const { deviceId } = view.devices[1]!;
  const messages = view.plugins.find((p) => p.name === "Messages")!;
  const change = pluginRulesView(messages).sources.find((s) => s.deviceId === deviceId)!;
  // The computer moves on; what the person saw of the plugin still holds.
  await saveAccess(client, view, { kind: "device", deviceId, access: "allow" });
  expect(await saveAccess(client, view, change.change("ask"))).toMatchObject({ outcome: "saved" });
  expect(await saveAccess(client, view, change.change("allow"))).toMatchObject({
    outcome: "conflict",
  });
});
