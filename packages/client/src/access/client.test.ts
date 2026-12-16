import { MockPersonalHost } from "../mock/mock-personal-host.js";
import { presenceHeader, decodePresenceProof } from "@opensteer/core";
import { AccessViewSchema } from "@opensteer/protocol";
import { describe, expect, it, vi, afterEach } from "vitest";
import { commandApproval, commandDecline } from "../host/command-request.js";
import { HttpHostClient } from "../host/host-session-client.js";
import { presenceSubject, presenceReason } from "../host/presence.js";
import { MockHostClient } from "../mock/mock-host-client.js";
import {
  accessCopy,
  accessRead,
  accessRevision,
  accessRequestView,
  appPickerView,
  readAppPage,
  deviceAccessView,
  pluginAccessView,
  saveAccess,
} from "./index.js";

const hosts: MockHostClient[] = [];
function create(available = true) {
  const client = new MockHostClient({ latencyMs: 0, accessRulesAvailable: available });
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
  it("never sends either command to an older Home", async () => {
    const mock = create(false);
    const fetch = vi.fn();
    const http = new HttpHostClient({ baseUrl: "http://mock-host", fetch, capabilities: [] });
    try {
      for (const client of [mock, http]) {
        expect(client.accessRulesAvailable()).toBe(false);
        await expect(client.getAccess()).rejects.toThrow(accessCopy.update);
        await expect(
          client.setAccess({
            kind: "plugin",
            pluginId: "plg_slack",
            source: { kind: "plugin" },
            rule: "ask",
          }),
        ).rejects.toThrow(accessCopy.update);
      }
      expect(fetch).not.toHaveBeenCalled();
      expect(requestOf(mock)).toBeUndefined();
      expect((await mock.rpc["access.get"]({})).ok).toBe(false);
    } finally {
      http.dispose();
    }
  });
  it("retries the same HTTP access change through the existing presence path", async () => {
    const mock = create();
    await mock.load();
    const transport = new MockPersonalHost(mock);
    const proof = { issuedAt: "2026-12-07T10:00:00.000Z", signature: "s".repeat(86) };
    const presence = vi.fn(async () => proof);
    const sent: string[] = [];
    const http = new HttpHostClient({
      baseUrl: "http://mock-host",
      capabilities: ["access-rules-v1"],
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
      const target = pluginAccessView(view, view.plugins[0]!).sources[0]!;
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
    expect(client.accessRulesAvailable()).toBe(true);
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
      expect(deviceAccessView(view, device).title).toBe("MacBook Air");
      const deviceChange = { kind: "device", access: "none", deviceId: device.deviceId } as const;
      await client.dispatch({ type: "access.set", change: deviceChange, idempotencyKey: "device" });
      await vi.waitFor(() => expect(get().devices[1]?.access).toBe("none"));
      const stale = await saveAccess(client, view, { ...deviceChange, access: "ask" });
      expect(stale).toMatchObject({ outcome: "conflict", message: accessCopy.conflict });
      expect(get().devices[1]?.access).toBe("none");
      const slack = view.plugins.find((p) => p.name === "Slack")!;
      const { target } = pluginAccessView(view, slack).sources[0]!;
      await client.dispatch({
        type: "access.set",
        change: { ...target, rule: "refuse" },
        idempotencyKey: "plugin",
      });
      await vi.waitFor(() =>
        expect(get().plugins.find((p) => p.name === "Slack")?.sources[0]?.decision).toBe("refuse"),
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
    expect(picker.rows).toMatchObject([{ title: "Slack", decision: "ask" }]);
    const result = await saveAccess(client, view, picker.rows[0]!.change("allow"));
    expect(result).toMatchObject({ decision: "allow", outcome: "saved", message: null });
    expect((await client.getAccess()).devices[0]!.apps!.set.map((a) => a.app.displayName)).toEqual([
      "Messages",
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
    await client.setAccess({ kind: "device", deviceId: mac.deviceId, access: "ask", reset: true });
    const reset = await client.getAccess();
    expect(reset.devices[0]).toMatchObject({
      changed: 0,
      apps: { rule: "ask", set: [] },
      files: { rule: "allow" },
    });
    expect(reset.plugins.find((p) => p.name === "Messages")!.sources[0]).toMatchObject({
      decision: "ask",
      own: null,
    });
  });
  it.each(["approve", "decline", "settings"])(
    "settles the pending Calendar proposal via %s",
    async (action) => {
      const client = create();
      const view = await client.getAccess();
      const request = requestOf(client)!;
      const card = accessRequestView(request, view)!;
      expect(card).toMatchObject({
        title: "Let Claude Code use Calendar on Studio Mac?",
        why: "It needs Calendar to look at Thursday’s events.",
        note: "Always allow saves this for next time. It also covers your tasks and Codex.",
        approve: "Always allow",
        decline: "Not now",
      });
      const subject = presenceSubject(commandApproval(request), () => request.command!)!;
      expect(subject.type).toBe("access.set");
      expect(presenceReason(subject, () => null)).toBe(accessCopy.confirmPlugin);
      if (action === "approve") await client.dispatch(commandApproval(request));
      if (action === "decline") await client.dispatch(commandDecline(request, "decline"));
      if (action === "settings" && card.target.kind === "plugin")
        await saveAccess(client, view, { ...card.target, rule: "allow" });
      expect(requestOf(client)).toBeUndefined();
      const next = await client.getAccess();
      expect(next.plugins[0]!.sources[0]!.decision).toBe(action === "decline" ? "ask" : "allow");
      expect(next.plugins[0]!.sources[1]!.own).toBeNull();
    },
  );
});

it.each(["approve", "decline", "settings"])(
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
    expect(card.title).toBe("Let this task use Keynote on MacBook Air?");
    expect(presenceSubject(commandApproval(ask), () => ask.command!)?.type).toBe("access.set");
    if (action === "approve") await client.dispatch(commandApproval(ask));
    if (action === "decline") await client.dispatch(commandDecline(ask, "decline"));
    if (action === "settings" && card.target.kind === "app")
      await saveAccess(client, view, { ...card.target, rule: "allow" });
    const settled = await client.readRequest(ask.originatingThreadId!, ask.id);
    expect(accessRequestView(settled!, await client.getAccess())).toMatchObject({
      result:
        action === "decline" ? accessCopy.declined : "Keynote on MacBook Air is now set to Allow.",
      approve: null,
      destination: card.destination,
    });
    expect(requestOf(client)).toBeDefined();
  },
);

it("judges a device's plugin against that device, not the first one that has it", async () => {
  const client = create();
  const view = await client.getAccess();
  const plugin = view.plugins.find((p) => p.fromDevice && p.sources.length > 1)!;
  const [first, second] = plugin.sources.map(({ source }) => {
    if (source.kind !== "device") throw new Error("A device plugin works on devices");
    return source;
  });
  // The first device moves on, so the two no longer share a revision.
  await saveAccess(client, view, { kind: "device", deviceId: first!.deviceId, access: "ask" });
  const later = await client.getAccess();
  const change = {
    kind: "plugin",
    pluginId: plugin.pluginId,
    source: second!,
    rule: "refuse",
  } as const;
  const revision = later.devices.find((d) => d.deviceId === second!.deviceId)!.revision;
  expect(accessRevision(later, change)).toBe(revision);
  expect(await saveAccess(client, later, change)).toMatchObject({ outcome: "saved" });
  expect(await saveAccess(client, later, change)).toMatchObject({ outcome: "conflict" });
});
