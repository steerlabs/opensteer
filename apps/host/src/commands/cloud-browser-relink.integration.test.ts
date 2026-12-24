import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { page } from "../browser/hosted-browser.test-support.js";
import { HostedCatalog } from "../browser/hosted-catalog.js";
import { HostedAccount, HostedHome } from "../browser/hosted-home.js";
import { commandHome } from "./command-home.test-support.js";

/**
 * A cloud browser may end an agent's connection, for one when it has no way out for a while. An
 * address is good for one connection, so only a new one leads back, and only the Home can ask.
 */
describe("An agent whose connection to a cloud browser ends", () => {
  const close: (() => Promise<unknown>)[] = [];
  let f: Awaited<ReturnType<typeof commandHome>>;
  let home: HostedHome;
  let work: HostedCatalog;
  let agent: Client;
  let desk: string;
  let fleet: Server;
  let away = false;
  /** Ends the connection at the step that names this, instead of answering it. */
  let breaksAt: string | undefined;
  let end = (socket: WebSocket) => socket.terminate();
  const connections = new WebSocketServer({ noServer: true });
  const unused = new Set<string>();
  const heard = { addresses: 0, refused: [] as string[], steps: [] as string[] };

  const script = async (code: string) =>
    (await f.call(agent, "browser_use", { profileId: work.profileId, code })) as {
      isError?: boolean;
      content: { text: string }[];
      structuredContent?: { status: string; error?: { code: string; next?: string } };
    };
  const openPage = () => `globalThis.desk = await openPage(${JSON.stringify(desk)});`;
  const read = (step: string) => `print(await desk.js(${JSON.stringify(step)}));`;
  const opens = async () => {
    const { isError, content } = await script(openPage() + read("title"));
    expect(isError, JSON.stringify(content)).not.toBe(true);
    expect(content[0]!.text).toBe("did title");
  };
  const cut = async () => {
    const [socket] = connections.clients;
    const ended = once(socket!, "close");
    end(socket!);
    await ended;
  };

  beforeAll(async () => {
    f = await commandHome(close);
    const { host, machine, owner } = f;
    await host.store.database
      .updateTable("runners")
      .set({ allowedModules: sql`'["agents","browser"]'::jsonb` })
      .where("id", "=", machine.runnerId)
      .execute();
    const make = async (id: string, name: string) =>
      (await HostedCatalog.create(
        host.store,
        id,
        owner,
        machine.runnerId,
        [machine.environmentId],
        () => {},
        name,
      ))!;
    const account = new HostedAccount(host.store, new URL("https://account.test"), vi.fn());
    home = new HostedHome(await make("one", "Personal"), account);
    work = await make("x-two", "Work");
    home.keep(work);
    host.runtime.browser.hosted = home;
    await work.hint({ browserId: "x-two", tabs: [page("desk")], closed: [], visits: [] });
    const [row] = await host.store.database
      .selectFrom("personalTabs")
      .select("id")
      .where("profileId", "=", work.profileId)
      .execute();
    desk = row!.id;
    agent = (await f.connect({ scope: "everything" })).client;

    fleet = createServer().listen(0, "127.0.0.1");
    await once(fleet, "listening");
    const { port } = fleet.address() as { port: number };
    home.ofBrowser("x-two")!.agent = async () => {
      const door = String(++heard.addresses);
      unused.add(door);
      return `ws://127.0.0.1:${port}/?door=${door}`;
    };
    let channels = 0;
    fleet.on("upgrade", (request, socket, head) => {
      const door = new URL(request.url!, "http://fleet.test").searchParams.get("door")!;
      const status = !unused.delete(door) ? "409 Conflict" : away ? "503 Service Unavailable" : "";
      if (status) {
        heard.refused.push(status);
        socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
        return;
      }
      connections.handleUpgrade(request, socket, head, (connection) => {
        const open = new Set<string>();
        const target = { ...page("desk"), targetId: "T-desk" };
        connection.on("message", (data) => {
          const { id, method, params, sessionId } = JSON.parse(String(data));
          const answer = (value: object) =>
            connection.send(JSON.stringify({ id, ...(sessionId ? { sessionId } : {}), ...value }));
          if (sessionId && !open.has(sessionId))
            return answer({ error: { code: -32001, message: "Session with given id not found." } });
          if (method === "Runtime.evaluate") {
            heard.steps.push(params.expression);
            if (params.expression === breaksAt) return end(connection);
            return answer({
              result: { result: { type: "string", value: "did " + params.expression } },
            });
          }
          if (method === "Opensteer.tabs") return answer({ result: { tabs: [target] } });
          if (method === "Target.getTargets")
            return answer({
              result: { targetInfos: [{ ...target, type: "page", attached: false }] },
            });
          if (method === "Target.attachToTarget") {
            open.add("channel-" + ++channels);
            return answer({ result: { sessionId: "channel-" + channels } });
          }
          return answer({ result: {} });
        });
      });
    });
  }, 120_000);
  beforeEach(() => {
    away = false;
    breaksAt = undefined;
    end = (socket) => socket.terminate();
    heard.addresses = 0;
    heard.refused.length = 0;
    heard.steps.length = 0;
  });
  afterAll(async () => {
    f.host.runtime.browser.hosted = undefined;
    home.close();
    for (const socket of connections.clients) socket.terminate();
    fleet.close();
    for (const stop of close) await stop();
  });

  it.each([
    ["with a word", (socket: WebSocket) => socket.close(1013, "No way out. Ask again.")],
    ["without one", (socket: WebSocket) => socket.terminate()],
  ])("finds its page again through a new address (ended %s)", async (_, how) => {
    end = how;
    await opens();
    await cut();
    // What it held is gone, and it is told how to go on. Nothing is asked of the browser for that.
    const before = { ...heard, steps: [...heard.steps] };
    const { isError, structuredContent } = await script(read("late"));
    expect(isError).toBe(true);
    expect(structuredContent?.error).toMatchObject({
      code: "page-ended",
      message: "This page handle has ended. Bind the tab again with openPage(tabId).",
    });
    expect(heard).toEqual(before);
    await opens();
    expect(heard.addresses).toBe(before.addresses + 1);
    expect(heard.refused).toEqual([]);
  });

  it("leaves the step that was cut unknown, and never does it again", async () => {
    await opens();
    breaksAt = "pay()";
    expect((await script(read("pay()"))).structuredContent).toMatchObject({
      status: "unknown",
      error: { code: "outcome-unknown" },
    });
    await opens();
    await opens();
    expect(heard.steps.filter((step) => step === "pay()")).toHaveLength(1);
  });

  it("tells a cut that changed nothing from one that may have", async () => {
    await opens();
    breaksAt = "document.readyState";
    expect((await script(read(breaksAt))).structuredContent).toMatchObject({
      status: "failed",
      error: {
        code: "conflict",
        next: "Use pages() and openPage(tabId) to bind an available tab.",
      },
    });
    await opens();
  });

  it("asks for one new address a call while the browser cannot be reached", async () => {
    await opens();
    away = true;
    await cut();
    for (const asked of [1, 2]) {
      const before = heard.addresses;
      const { structuredContent } = await script(openPage());
      expect(structuredContent).toMatchObject({
        status: "failed",
        error: { message: "This cloud browser did not open in time.", next: "Try again." },
      });
      expect(heard.addresses).toBe(before + 1);
      expect(heard.refused).toHaveLength(asked);
    }
    away = false;
    await opens();
    expect(heard.refused).not.toContain("409 Conflict");
  });
});
