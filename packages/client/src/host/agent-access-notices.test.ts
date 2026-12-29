// @vitest-environment happy-dom
import { createId } from "@opensteer/core";
import { expect, it, vi } from "vitest";
import { MockHostClient } from "../mock/mock-host-client.js";
import {
  onLocalAccessNotice,
  sendWithAccessNotice,
  shouldShowAccessNotice,
} from "./agent-access-notices.js";

it("shares only the exact Allow notice with live tabs of the same person and Home", async () => {
  const channels = new Set<Channel>();
  class Channel {
    onmessage?: (event: { data: unknown }) => void;
    readonly name: string;
    constructor(name: string) {
      this.name = name;
      channels.add(this);
    }
    postMessage(data: unknown) {
      for (const c of channels) if (c !== this && c.name === this.name) c.onmessage?.({ data });
    }
    close() {
      channels.delete(this);
    }
  }
  vi.stubGlobal("BroadcastChannel", Channel);
  const clients = Array.from({ length: 4 }, () => new MockHostClient({ latencyMs: 0 }));
  const sender = clients[0]!;
  const snapshot = sender.getSnapshot();
  const peer = clients[1]!;
  const person = clients[2]!;
  const home = clients[3]!;
  vi.spyOn(peer, "getSnapshot").mockReturnValue(snapshot);
  vi.spyOn(person, "getSnapshot").mockReturnValue({
    ...snapshot,
    user: { ...snapshot.user!, id: createId("user") },
  });
  vi.spyOn(home, "getSnapshot").mockReturnValue({
    ...snapshot,
    deploymentId: createId("deployment"),
  });
  const seen = vi.fn();
  const clean = [peer, person, home].map((client) => onLocalAccessNotice(client, seen));
  const id = createId("notification");
  try {
    let early: boolean | Promise<boolean> = true;
    await sendWithAccessNotice(
      sender,
      {
        type: "connection.authorize",
        requestId: "r".repeat(43),
        idempotencyKey: "approval",
        decision: {
          kind: "approve",
          label: "Helper",
          accessMode: "approval-required",
          grant: { scope: "everything" },
        },
      },
      async () => {
        early = shouldShowAccessNotice(peer, { id });
        return {
          type: "connection.authorize",
          completionPath: "/oauth/mcp/complete?ok",
          accessNoticeId: id,
        };
      },
    );
    expect(await early).toBe(false);
    expect(seen).toHaveBeenCalledTimes(1);
    expect(shouldShowAccessNotice(peer, { id })).toBe(false);
    expect(shouldShowAccessNotice(person, { id })).toBe(true);
    expect(shouldShowAccessNotice(home, { id })).toBe(true);
    expect(shouldShowAccessNotice(peer, { id: createId("notification") })).toBe(true);
  } finally {
    clean.forEach((close) => close());
    clients.forEach((client) => client.dispose());
    vi.unstubAllGlobals();
  }
});

it("uses the mock Home’s own browser record in the notice", async () => {
  const client = new MockHostClient({ latencyMs: 0 });
  const grant = { scope: "selected", tasks: false, resources: [] } as const;
  try {
    const created = await client.dispatch({
      type: "connection.token.create",
      label: "OpenCode",
      accessMode: "auto",
      grant,
      idempotencyKey: "notice-agent",
    });
    if (created.type !== "connection.token.create") throw new Error("Missing connection");
    await client.dispatch({
      type: "connection.update",
      connectionId: created.connection.id,
      expectedRevision: 1,
      grant,
      newBrowser: { homeRunnerId: client.getSnapshot().browserProfileHomes?.[0] ?? null },
      idempotencyKey: "notice-browser",
    });
    expect(client.getSnapshot().agentAccessNotices?.map(({ body }) => body)).toEqual([
      "“OpenCode” can now use its own browser",
      "“OpenCode” connected",
    ]);
  } finally {
    client.dispose();
  }
});
