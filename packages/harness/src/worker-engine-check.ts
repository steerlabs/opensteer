import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { SignInRenewalOutcome } from "./sign-in-renewal.js";
import type { HarnessProcessLaunchWrapper } from "./types.js";
import { examinedEngineVariables, workerRunEnvironment } from "./worker-environment.js";

/**
 * What examining one installed engine showed. `refused` is kept for evidence:
 * the engine ran and behaved in a way a worker's sign-in cannot work with.
 * Anything that stopped the examination before it could tell (the engine was
 * killed, exited with an error, a disk filled, time ran out) is thrown
 * instead, leaves the question open and is tried again.
 */
export type WorkerEngineFinding =
  { readonly outcome: "passed" } | { readonly outcome: "refused"; readonly reason: string };

/** What an examination learned so far, kept so that one cut short can still say. */
export interface WorkerEngineNotes {
  /** What the engine was doing, as in "while starting". */
  stage: string;
  version?: string | undefined;
  /** Every host but its provider the engine asked for. Each was refused it. */
  readonly otherHosts: Set<string>;
}

export interface WorkerEngineExamination {
  /** Private to this examination and removed after it: the engine's home, never the person's. */
  readonly directory: string;
  readonly notes: WorkerEngineNotes;
  /** Aborted once the examination has taken too long or the Runner stops. */
  readonly signal: AbortSignal;
  /** Contains every process the examination starts. */
  readonly wrapProcessLaunch: HarnessProcessLaunchWrapper;
}

/** An installed engine whose subscription Runs wait for an examination before being placed. */
export interface WorkerEngine {
  readonly name: string;
  /** Absolute. */
  readonly executable: string;
  /** Raised when the examination itself changes, so that earlier verdicts no longer count. */
  readonly revision: number;
  /**
   * The version the engine itself reports. The executable may be a script or a
   * launcher for a binary updated elsewhere, which only this shows.
   */
  version(): Promise<string | undefined>;
  examine(examination: WorkerEngineExamination): Promise<WorkerEngineFinding>;
}

/** The Runner's record of which engines were examined. Absent, no subscription Run is placed. */
export interface WorkerEngineVerdicts {
  /** Whether this copy of the engine passed. One not known yet did not, and is examined for later. */
  placeable(engine: WorkerEngine): Promise<boolean>;
  /** Pause this account on this copy after a worker sign-in refusal, for `pauseMs` if given. */
  distrust(engine: WorkerEngine, pauseMs?: number): void;
}

/** A loopback stand-in for an engine's provider. It is also the engine's only way anywhere else. */
export interface EngineProviderStandIn {
  readonly url: string;
  close(): Promise<void>;
}

export interface EngineProviderStandInOptions {
  readonly answer: (request: IncomingMessage, response: ServerResponse) => void;
  /** The status answering a WebSocket; by default the one engines take to mean "use HTTP". */
  readonly upgrade?: (request: IncomingMessage) => 401 | 426;
  /**
   * A request for any other host, which is refused, so no real provider is
   * reached. `request` carries its headers only when it was not encrypted.
   */
  readonly otherHost: (host: string, request: IncomingMessage | undefined) => void;
}

const requestMaxBytes = 8 * 1024 * 1024;
const upgradeRefusals = { 401: "401 Unauthorized", 426: "426 Upgrade Required" } as const;

export async function startEngineProviderStandIn({
  answer,
  otherHost,
  upgrade = () => 426,
}: EngineProviderStandInOptions): Promise<EngineProviderStandIn> {
  const server = createServer((request, response) => {
    let bytes = 0;
    request.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > requestMaxBytes) request.destroy();
    });
    request.on("error", () => undefined);
    request.once("end", () => {
      // A proxied request names its host in full.
      if (request.url?.startsWith("/")) return answer(request, response);
      response.writeHead(502).end();
      otherHost(URL.parse(request.url ?? "")?.host ?? "unknown", request);
    });
  });
  server.on("connect", (request, socket) => {
    socket.on("error", () => undefined);
    socket.end("HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\n\r\n");
    otherHost(request.url ?? "unknown", undefined);
  });
  server.on("upgrade", (request, socket) => {
    socket.on("error", () => undefined);
    const body = `content-length: 0\r\n\r\n`;
    if (!request.url?.startsWith("/")) {
      socket.end(`HTTP/1.1 502 Bad Gateway\r\n${body}`);
      return otherHost(URL.parse(request.url ?? "")?.host ?? "unknown", request);
    }
    socket.end(`HTTP/1.1 ${upgradeRefusals[upgrade(request)]}\r\n${body}`);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

/**
 * The environment of a Run on a worker, as `workerRunEnvironment` builds it
 * for one, in a home of the engine's own and with no way to another host.
 */
export async function examinedEngineEnvironment(
  home: string,
  environment: Readonly<Record<string, string>>,
  standIn: EngineProviderStandIn,
): Promise<Record<string, string>> {
  const variables = examinedEngineVariables(home, standIn.url);
  for (const directory of new Set(Object.values(variables)))
    if (directory.startsWith(home)) await mkdir(directory, { recursive: true, mode: 0o700 });
  return workerRunEnvironment({ ...environment, ...variables });
}

/** Answers with server-sent events, each named by its own `type`. */
export function answerWithEvents(
  response: ServerResponse,
  events: readonly { readonly type: string }[],
): void {
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const event of events)
    response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  response.end();
}

export function answerWithJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

export function refusedFinding(reason: string): WorkerEngineFinding {
  return { outcome: "refused", reason };
}

/** Random non-real credential value used only against local check stand-ins. */
export function standInSecret(): string {
  return "opensteer-stand-in-" + randomBytes(16).toString("base64url");
}

/** Interprets the outcome of a renewal self-check consistently across engines. */
export function renewalCheckFinding(options: {
  readonly signal: AbortSignal;
  readonly outcome: SignInRenewalOutcome;
  readonly failure: unknown;
  readonly asked: boolean;
  readonly notAskedReason: string;
}): WorkerEngineFinding {
  options.signal.throwIfAborted();
  if (options.outcome === "renewed") return { outcome: "passed" };
  // Its own failure can have a passing cause, such as a full disk.
  if (options.failure !== undefined) throw options.failure;
  return refusedFinding(
    options.asked ? "it asked for a renewed sign-in but did not save it" : options.notAskedReason,
  );
}
