import {
  AgentConnectionSignInStatusSchema,
  agentConnectionConsentRefusals,
  agentConnectionSignInStatusPath,
  type AgentConnectionPendingSignIn,
  type AgentConnectionSignInStatus,
} from "@opensteer/protocol";
import { classifyClientFailure } from "../connections/operation-error.js";
import { createClientRead, type ClientRead } from "../reads/client-read.js";
import type { HostClient } from "./client.js";
import { mutationIdempotencyKey, unwrapRpcResult } from "./host-session-client.js";

/**
 * Tells the Home the person just chose to connect `agent` (its directory id, which an
 * add-an-agent guide's id is): for ten minutes its one sign-in is listed as expected. It
 * approves nothing.
 */
export async function expectAgentConnection(
  client: Pick<HostClient, "dispatch">,
  agent: string,
): Promise<{ readonly expiresAt: string }> {
  const result = await client.dispatch({
    type: "connection.intent.create",
    agent,
    idempotencyKey: mutationIdempotencyKey("connection-intent"),
  });
  if (result.type !== "connection.intent.create") throw new Error("Unexpected intent result.");
  return { expiresAt: result.expiresAt };
}

const signIns = new WeakMap<object, ClientRead<readonly AgentConnectionPendingSignIn[]>>();
/**
 * Sign-ins waiting for the person's answer, oldest first, so any of their apps can show them.
 * Read again whenever the Home says connections changed (one arrived, was answered or expired).
 */
export function agentSignInsRead(
  client: Pick<
    HostClient,
    "connection" | "rpc" | "subscribe" | "getSnapshot" | "subscribeConnectionsChanged"
  >,
): ClientRead<readonly AgentConnectionPendingSignIn[]> {
  let read = signIns.get(client);
  if (!read) {
    read = createClientRead(client, {
      key: "agent-sign-ins",
      label: "agents waiting to connect",
      read: async (signal) =>
        unwrapRpcResult(await client.rpc["connections.authorizations.list"]({}, { signal }))
          .authorizations,
      subscribeInvalidation: (listener) => client.subscribeConnectionsChanged(listener),
    });
    signIns.set(client, read);
  }
  return read;
}

/**
 * How many waiting sign-ins say they are the same agent as `signIn` (it included): by its
 * verified directory entry, else by the name it gives itself. More than one means the person
 * must go by the code, never by which card looks right.
 */
export function sameAgentSignIns(
  signIns: readonly AgentConnectionPendingSignIn[],
  signIn: AgentConnectionPendingSignIn,
): number {
  const agent = (entry: AgentConnectionPendingSignIn) =>
    entry.identityAtConsent?.kind === "verified"
      ? `directory:${entry.identityAtConsent.directoryId}`
      : `name:${entry.clientName}`;
  return signIns.filter((entry) => agent(entry) === agent(signIn)).length;
}

/** A closed request and one that timed out both read as not found. The reason tells them apart. */
export function agentConsentReadFailure(error: unknown): {
  readonly kind: "answered" | "expired" | "failed";
} {
  const { code, reason } = classifyClientFailure(error);
  if (reason === agentConnectionConsentRefusals.answered) return { kind: "answered" };
  return code === "not_found" ? { kind: "expired" } : { kind: "failed" };
}

/** The Home refused an approval for its code: none was given, or it did not match. */
export function signInCodeRefusal(error: unknown): "required" | "mismatch" | null {
  const reason = classifyClientFailure(error).reason;
  return reason === agentConnectionConsentRefusals.codeRequired
    ? "required"
    : reason === agentConnectionConsentRefusals.codeMismatch
      ? "mismatch"
      : null;
}

/**
 * Reads a sign-in as the page that started it, on the Host's own origin, with that browser's
 * cookie: its code while it waits. Another browser, or a sign-in that is gone, reads expired.
 * With `wait` the Home holds the request until the person answers or a short while passes.
 */
export async function agentSignInStatus(input: {
  readonly origin: string;
  readonly requestId: string;
  readonly wait?: boolean;
  readonly signal?: AbortSignal;
  readonly fetch?: typeof fetch;
}): Promise<AgentConnectionSignInStatus> {
  const url = new URL(agentConnectionSignInStatusPath, input.origin);
  url.searchParams.set("request", input.requestId);
  if (input.wait) url.searchParams.set("wait", "1");
  const response = await (input.fetch ?? fetch)(url, {
    ...(input.signal ? { signal: input.signal } : {}),
    // The binding cookie is the whole proof that this is the browser that started it.
    credentials: "same-origin",
    cache: "no-store",
    headers: { accept: "application/json" },
  });
  if (!response.ok) throw new Error(`Sign-in status returned HTTP ${response.status}`);
  return AgentConnectionSignInStatusSchema.parse(await response.json());
}

export type AgentSignInOutcome =
  /** Answered on some device: open `completion` here to hand the answer back to the agent. */
  | { readonly kind: "decided"; readonly completion: string }
  /** Unknown, expired, ended or already finished: start again from the agent. */
  | { readonly kind: "expired" };

/**
 * For the page that started a sign-in: shows its code (`onWaiting`) and waits, one held request
 * at a time, until the person answers on any device, then says where to go. A failed request
 * waits a growing while before the next; nothing polls in a loop.
 */
export async function waitForAgentSignIn(input: {
  readonly origin: string;
  readonly requestId: string;
  readonly signal: AbortSignal;
  readonly onWaiting?: (
    waiting: Extract<AgentConnectionSignInStatus, { status: "waiting" }>,
  ) => void;
  readonly fetch?: typeof fetch;
  /** Waits between failed requests; `setTimeout` by default. */
  readonly delay?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
}): Promise<AgentSignInOutcome> {
  const delay = input.delay ?? abortableDelay;
  let failures = 0;
  let wait = false;
  for (;;) {
    input.signal.throwIfAborted();
    try {
      const status = await agentSignInStatus({
        origin: input.origin,
        requestId: input.requestId,
        wait,
        signal: input.signal,
        ...(input.fetch ? { fetch: input.fetch } : {}),
      });
      failures = 0;
      if (status.status === "expired") return { kind: "expired" };
      if (status.status === "decided")
        return { kind: "decided", completion: new URL(status.completionPath, input.origin).href };
      input.onWaiting?.(status);
      wait = true;
    } catch (error) {
      if (input.signal.aborted) throw error;
      failures += 1;
      await delay(Math.min(30_000, 1_000 * 2 ** Math.min(failures - 1, 5)), input.signal);
    }
  }
}

function abortableDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = () => {
      signal.removeEventListener("abort", aborted);
      resolve();
    };
    const timer = setTimeout(done, milliseconds);
    const aborted = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", aborted, { once: true });
  });
}
