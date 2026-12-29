import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import puppeteer from "puppeteer-core";
import WebSocket, { WebSocketServer } from "ws";
import type { HostedCatalog } from "../../host/src/browser/hosted-catalog.js";
import { hostedStandard } from "../../host/src/browser/hosted-cdp.js";
import {
  routerStandardTransport,
  type StandardCdpTransport,
} from "../../host/src/browser/standard-cdp-transport.js";
import { cleanup } from "../src/browser/browser-test-lifecycle.js";
import { executablePath, startFollowSession } from "../src/browser/chromium.test-support.js";

/** The person's own way to the browser, beside the client's. */
export type Person = (method: string, parameters?: object) => Promise<unknown>;
export interface Road {
  readonly transport: StandardCdpTransport;
  readonly person: Person;
  /** A second connection to the same page, where the browser is the computer's own. */
  readonly another?: () => StandardCdpTransport;
}
interface RoadOptions {
  readonly args?: readonly string[];
  readonly accountOrigins?: readonly string[];
  /** One of the person's own agents, which works in their whole profile. */
  readonly whole?: boolean;
  /** The Home says it checks what the agent's person agreed to; so it does unless a test asks. */
  readonly signInConsent?: boolean;
}

async function socketServer(connect: (socket: WebSocket) => void) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  server.on("connection", connect);
  await once(server, "listening");
  cleanup.push(async () => {
    for (const client of server.clients) client.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const addresses = ({ accountOrigins = ["https://accounts.example"] }: RoadOptions) => ({
  origins: ["https://home.example"],
  loopbackPorts: [],
  accountOrigins: [...accountOrigins],
});
export async function local(signal: AbortSignal, options: RoadOptions = {}): Promise<Road> {
  const { browser, controller, rootSurfaceId } = await startFollowSession({
    claims: { homeAddresses: addresses(options) },
    args: ["--site-per-process", ...(options.args ?? [])],
  });
  // Only a saved profile is open whole, and that needs the computer's key store: a guest one
  // stands in for it here.
  if (options.whole) Object.defineProperty(browser.cdp, "dedicatedContext", { value: true });
  const connect = () => {
    const client = controller.openStandardCdp(
      options.whole ?? false,
      () => client.close(),
      options.whole
        ? undefined
        : {
            attachmentId: randomUUID(),
            seedSurfaceId: rootSurfaceId,
          },
      options.signInConsent ?? true,
    );
    return routerStandardTransport(client, "session", signal);
  };
  return {
    transport: connect(),
    another: connect,
    person: (method, parameters = {}) => browser.cdp.send(method, { ...parameters }),
  };
}

export async function hosted(signal: AbortSignal, options: RoadOptions = {}): Promise<Road> {
  const browser = await puppeteer.launch({
    executablePath,
    headless: true,
    args: ["--site-per-process", "--no-sandbox", ...(options.args ?? [])],
  });
  cleanup.push(() => browser.close());
  const root = await browser.target().createCDPSession();
  const inventory = async () =>
    (await root.send("Target.getTargets")).targetInfos
      .filter((t) => t.type === "page")
      .map((t) => ({
        id: t.targetId,
        targetId: t.targetId,
        title: t.title,
        url: t.url,
        openerId: t.openerId ?? null,
        documentId: t.targetId,
      }));
  const seed = (await inventory())[0]!.id;
  // Supply the hosted tab inventory, leaving Chromium to answer all CDP commands.
  const upstream = await socketServer((socket) => {
    const chrome = new WebSocket(browser.wsEndpoint());
    socket.pause();
    chrome.on("open", () => socket.resume());
    chrome.on("message", (data) => socket.send(data.toString()));
    socket.on("close", () => chrome.close());
    socket.on("message", (data) => {
      const { id, method } = JSON.parse(data.toString());
      if (method !== "Opensteer.tabs") {
        chrome.send(data.toString());
        return;
      }
      void inventory()
        .then((tabs) => socket.send(JSON.stringify({ id, result: { tabs } })))
        .catch(() => socket.terminate());
    });
  });
  const homeAddresses = addresses(options);
  const transport = await hostedStandard(
    {
      connection: true,
      signInConsent: options.signInConsent ?? true,
      homeAddresses: () => homeAddresses,
      grant: async () => upstream,
      authorize: async () => {},
      targets: async () => {},
      catalog: {
        id: (id: string) => id,
        target: async (id: string) => id,
        observeTargets: () => () => {},
        tabs: { isPinned: async () => false },
      } as unknown as HostedCatalog,
      seed: seed as NonNullable<Parameters<typeof hostedStandard>[0]["seed"]>,
    },
    signal,
  );
  return {
    transport,
    person: (method, parameters = {}) => root.send(method as never, parameters as never),
  };
}

/** `told` gets every line the client is sent, as it is sent. */
export async function endpoint(transport: StandardCdpTransport, told?: string[]) {
  cleanup.push(async () => transport.close());
  return socketServer((socket) => {
    transport.onFrame((frame) => {
      told?.push(frame.toString());
      socket.send(frame.toString());
    });
    let written = Promise.resolve();
    socket.on("message", (data) => {
      written = written.then(() => transport.send(Buffer.from(data.toString())));
    });
    socket.on("close", () => transport.close());
  });
}
