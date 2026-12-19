import { createHash } from "node:crypto";
import { withAgent } from "./probe.js";
import type { AcpProtocolVersion } from "../types.js";
import { stripVTControlCharacters } from "node:util";
import {
  Deferred,
  spawnSupervised,
  type HarnessAuthenticationResult,
  type HarnessAuthenticationStart,
  type HarnessProcessLaunch,
} from "@opensteer/harness";

/** Copilot's CLI owns the login and its storage. Only the device challenge leaves the Runner. */
export async function copilotSignIn(
  launch: HarnessProcessLaunch,
  signal: AbortSignal,
): Promise<HarnessAuthenticationStart> {
  const child = spawnSupervised({
    ...launch,
    args: ["login", "--device-code"],
    signal: AbortSignal.any([signal, AbortSignal.timeout(10 * 60_000)]),
    abortGraceMs: 250,
  });
  const start = new Deferred<HarnessAuthenticationStart>();
  const tails = { stdout: "", stderr: "" };
  const cancel = () => child.terminate(200);
  const result: Promise<HarnessAuthenticationResult> = child.exited.then(
    ({ code }) =>
      code === 0
        ? { status: "ready" as const }
        : { status: "failed" as const, detail: "Copilot sign-in did not finish. Try again." },
    () => ({ status: "failed" as const, detail: "Could not start Copilot sign-in." }),
  );
  const observe = (stream: keyof typeof tails) => (chunk: Buffer) => {
    tails[stream] = stripVTControlCharacters((tails[stream] + chunk.toString("utf8")).slice(-4096));
    const tail = tails.stdout + " " + tails.stderr;
    const code = /\b[A-Z0-9]{4}-[A-Z0-9]{4}\b/u.exec(tail)?.[0];
    if (code && tail.includes("https://github.com/login/device")) {
      start.resolve({
        status: "pending",
        cancel,
        result,
        challenge: {
          kind: "device-code",
          verificationUrl: "https://github.com/login/device",
          userCode: code,
        },
      });
    }
  };
  const stdout = observe("stdout"),
    stderr = observe("stderr");
  child.child.stdout.on("data", stdout);
  child.child.stderr.on("data", stderr);
  const timer = setTimeout(() => void cancel().catch(() => undefined), 30_000);
  try {
    return await Promise.race([
      start.promise,
      result.then((outcome) => {
        if (outcome.status === "failed") throw new Error(outcome.detail);
        return outcome;
      }),
    ]);
  } finally {
    clearTimeout(timer);
    child.child.stdout.off("data", stdout);
    child.child.stderr.off("data", stderr);
  }
}

export function methodId(nativeId: string) {
  return "acp-" + createHash("sha256").update(nativeId).digest("hex").slice(0, 32);
}

/** Advertise URL elicitation only while an explicitly selected login is in progress. */
export async function agentSignIn(
  launch: HarnessProcessLaunch,
  parent: AbortSignal,
  preferred: AcpProtocolVersion | undefined,
  selected: string,
): Promise<HarnessAuthenticationStart> {
  const controller = new AbortController();
  const signal = AbortSignal.any([parent, controller.signal, AbortSignal.timeout(5 * 60_000)]);
  const start = new Deferred<HarnessAuthenticationStart>();
  const confirmation = new Deferred<boolean>();
  let authenticating = false;
  let challenged = false;
  const result: Promise<HarnessAuthenticationResult> = withAgent(
    launch,
    signal,
    preferred,
    async (client, info) => {
      const method = info.authMethods.find(
        (entry) => !entry.terminal && !entry.environment && methodId(entry.id) === selected,
      );
      if (!method) throw new Error("This sign-in method is no longer offered by the agent.");
      authenticating = true;
      try {
        await client.authenticate(method.id, signal, { timeoutMs: 5 * 60_000 });
        signal.throwIfAborted();
        return { status: "ready" as const };
      } finally {
        authenticating = false;
        confirmation.resolve(false);
      }
    },
    async (request, requestSignal) => {
      if (
        !authenticating ||
        challenged ||
        request.mode !== "url" ||
        !request.url ||
        request.url.length > 2048
      )
        return { action: "decline" };
      const url = URL.parse(request.url);
      if (
        !url ||
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        url.href.length > 2048
      )
        return { action: "decline" };
      challenged = true;
      const abort = AbortSignal.any([signal, requestSignal]);
      if (abort.aborted) return { action: "cancel" };
      const onAbort = () => confirmation.resolve(false);
      abort.addEventListener("abort", onAbort, { once: true });
      try {
        start.resolve({
          status: "pending",
          result,
          cancel: async () => {
            controller.abort();
            await result;
          },
          submit: async (value) => {
            if (value.trim().toLowerCase() !== "done")
              throw new Error("Enter Done after signing in.");
            confirmation.resolve(true);
          },
          challenge: {
            kind: "browser-code",
            authorizationUrl: url.href,
            inputPrompt: "After signing in, enter Done.",
          },
        });
        return (await confirmation.promise)
          ? { action: "accept", content: {} }
          : { action: "cancel" };
      } finally {
        abort.removeEventListener("abort", onAbort);
      }
    },
  ).catch(() => ({
    status: "failed" as const,
    detail: "Agent sign-in did not finish. Refresh and try again.",
  }));
  return Promise.race([
    start.promise,
    result.then((outcome) => {
      if (outcome.status === "failed") throw new Error(outcome.detail);
      return outcome;
    }),
  ]);
}
