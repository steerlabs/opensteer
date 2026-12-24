// @vitest-environment happy-dom

import { MockHostClient, MockPersonalHost, type MockPersonalSocket } from "@opensteer/client/mock";
import { hostMessageOutbox, type HttpHostClient } from "@opensteer/client/host";
import { createId } from "@opensteer/core";
import { expectedMutationSessionHeader } from "@opensteer/protocol";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createBrowserHostClient } from "./browser-host-client.js";

beforeEach(() => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  window.localStorage.clear();
});
afterEach(() => vi.unstubAllGlobals());

/** A browser's page on one Home, which answers under the session its cookie names now. */
function browser() {
  const seed = new MockHostClient({ latencyMs: 0 });
  const host = new MockPersonalHost(seed);
  const first = seed.getSnapshot().sessionId!;
  const cookie = { session: first as string, up: true };
  const messages: string[] = [];
  const refused: string[] = [];
  const open = () => {
    const shown: (string | undefined)[] = [];
    const client: HttpHostClient = createBrowserHostClient({
      baseUrl: "http://localhost:3000",
      capabilities: [],
      fetch: async (input, init) => {
        if (!cookie.up) throw new TypeError("Unreachable.");
        const headers = new Headers(init?.headers);
        // As the Home does: a command naming another session than the cookie's is refused.
        const named = headers.get(expectedMutationSessionHeader);
        if (named !== null && named !== cookie.session) {
          refused.push(String(init?.body));
          return Response.json(
            {
              ok: false,
              error: {
                code: "forbidden",
                reason: "session-changed",
                message: "Another sign-in.",
                retryable: false,
              },
            },
            { status: 403 },
          );
        }
        headers.delete(expectedMutationSessionHeader);
        if (String(input).includes("/commands.dispatch")) {
          const command = JSON.parse(String(init?.body)) as {
            type: string;
            content?: { text?: string }[];
          };
          if (command.type === "thread.sendMessage")
            messages.push(command.content?.[0]?.text ?? "");
        }
        return host.fetch(input, { ...init, headers });
      },
      webSocketFactory: () => {
        if (!cookie.up) throw new Error("Unreachable.");
        const socket: MockPersonalSocket = host.connect();
        const deliver = socket.deliver.bind(socket);
        socket.deliver = (message) =>
          deliver(JSON.parse(JSON.stringify(message).replaceAll(first, cookie.session)));
        const send = socket.send.bind(socket);
        // A Home resumes nothing for a session that isn't the one asking.
        socket.send = (data) => {
          const frame = JSON.parse(String(data));
          if (cookie.session !== first && frame.type === "client.attach") delete frame.cursor;
          delete frame.expectedSessionId;
          send(JSON.stringify(frame));
        };
        return socket;
      },
    });
    client.subscribe(() => shown.push(client.getSnapshot().sessionId));
    return { client, shown };
  };
  return { cookie, first, host, messages, open, refused, seed };
}

it("a browser sends no message under another sign-in than it was written under", async () => {
  const page = browser();
  const threadId = page.seed.getSnapshot().threads.find(({ purpose }) => purpose === "task")!.id;
  const one = page.open();
  await vi.waitFor(() => expect(one.client.getSnapshot().connection).toBe("connected"));
  page.cookie.up = false;
  for (const socket of page.host.sockets) socket.close();
  const write = (client: HttpHostClient, text: string) =>
    hostMessageOutbox(client)!.enqueue({
      type: "thread.sendMessage",
      threadId,
      content: [{ type: "text", text }],
      idempotencyKey: crypto.randomUUID(),
    } as never);
  await write(one.client, "from the first");
  one.client.dispose();
  page.cookie.up = true;
  page.cookie.session = createId("authSession");
  const two = page.open();
  await vi.waitFor(() =>
    expect(two.client.connection.getSnapshot()).toMatchObject({ phase: "ready" }),
  );
  await write(two.client, "from the second");
  await vi.waitFor(() => expect(page.messages).toContain("from the second"));
  expect(page.messages).toEqual(["from the second"]);
  expect(page.refused).toEqual([]);
  two.client.dispose();
});
