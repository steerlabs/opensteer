import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { constants } from "node:os";
import { join } from "node:path";
import type { Options, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  answerWithEvents,
  answerWithJson,
  examinedEngineEnvironment,
  startEngineProviderStandIn,
  startSignInServiceStandIn,
  type SupervisedProcess,
  type WorkerEngineExamination,
  type WorkerEngineFinding,
} from "@opensteer/harness";
import type { ClaudeAgentSdk } from "./claude-driver.js";
import { supervisedClaudeSpawn } from "./sdk-process.js";
import { startClaudeWorkerRelay } from "./worker-relay.js";
import { renewClaudeSignIn, type ClaudeRenewal } from "./worker-sign-in.js";

export interface ClaudeRelayExamination extends WorkerEngineExamination {
  readonly sdk: ClaudeAgentSdk;
  readonly executable: string;
  readonly nodeExecutable?: string;
  /** What a Run of this account starts with. */
  readonly environment: Readonly<Record<string, string>>;
  /** Builds the environment of a Run on a worker. */
  readonly runEnvironment: (
    supplied: Readonly<Record<string, string>>,
  ) => Record<string, string | undefined>;
  readonly managedSettings: NonNullable<Options["managedSettings"]>;
  /**
   * The renewal of the sign-in in the home `surroundings` name, as a real one
   * is made; `additions` reach only its process. Absent where a worker's
   * sign-in is never renewed.
   */
  readonly renewal?: (
    surroundings: Readonly<Record<string, string>>,
    additions: Readonly<Record<string, string>>,
  ) => Promise<ClaudeRenewal>;
  /** How long that renewal is given to save the sign-in. */
  readonly renewalHoldMs?: number;
}

const refused = (reason: string): WorkerEngineFinding => ({ outcome: "refused", reason });

/**
 * Whether the installed Claude can serve a Run on a worker: it runs a turn
 * there without the sign-in, and here it renews that sign-in in time.
 */
export async function examineClaudeRelay(
  examination: ClaudeRelayExamination,
): Promise<WorkerEngineFinding> {
  const turn = await examineTurn(examination);
  if (turn.outcome !== "passed" || !examination.renewal) return turn;
  // The turn was its first start in this home. Claude renews there in ways it
  // does not in a home in use, which every real one is.
  return examineRenewal(examination, examination.renewal);
}

/**
 * Runs one turn of the installed Claude as a Run on a worker would: through
 * the SDK and the Run's own relay, holding only the relay's address and
 * placeholder. The relay forwards to a stand-in for Anthropic with a made-up
 * credential, so a request the stand-in receives is one the relay accepted,
 * with the placeholder as its credential, on a path it serves.
 */
async function examineTurn(examination: ClaudeRelayExamination): Promise<WorkerEngineFinding> {
  const { directory, executable, nodeExecutable, notes, sdk, signal } = examination;
  const accessToken = "opensteer-stand-in-" + randomBytes(16).toString("base64url");
  const answer = randomBytes(8).toString("hex");
  const abortController = new AbortController();
  const seen: { served: boolean; turnedAway?: "credential" | "path" } = { served: false };
  const provider = await startEngineProviderStandIn({
    answer(request, response) {
      if (request.headers.authorization !== "Bearer " + accessToken)
        return answerWithJson(response, 401, {
          type: "error",
          error: { type: "authentication_error", message: "Not the stand-in's credential" },
        });
      if (request.url?.startsWith("/v1/messages/"))
        return answerWithJson(response, 200, { input_tokens: 1 });
      seen.served = true;
      notes.stage = "finishing its turn";
      answerWithEvents(response, claudeAnswer(answer));
    },
    // On a worker that host could be reached, and would be sent the
    // placeholder. Claude may retry for minutes, so it is ended here.
    otherHost(host) {
      notes.otherHosts.add(host);
      abortController.abort();
    },
  });
  const relay = await startClaudeWorkerRelay({
    read: () =>
      Promise.resolve({ state: "signed-in", credential: { accessToken, expiresAt: undefined } }),
    renew: () => Promise.resolve("unchanged"),
    turnedAway: (request) => (seen.turnedAway ??= request),
    upstream: new URL(provider.url),
  });
  const abort = () => abortController.abort(signal.reason);
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  const engine: { exited?: SupervisedProcess["exited"] } = {};
  let result: SDKResultMessage | undefined;
  let failure: unknown;
  try {
    const surroundings = await examinedEngineEnvironment(
      directory,
      examination.environment,
      provider,
    );
    notes.stage = "making its model request";
    const query = sdk.query({
      prompt: "Reply with one word.",
      options: {
        abortController,
        cwd: directory,
        env: {
          ...examination.runEnvironment({
            ...surroundings,
            CLAUDE_CONFIG_DIR: claudeHome(directory),
            ...relay.environment,
          }),
          ENABLE_TOOL_SEARCH: "true",
        },
        includePartialMessages: true,
        managedSettings: examination.managedSettings,
        pathToClaudeCodeExecutable: executable,
        persistSession: false,
        settingSources: [],
        skills: [],
        strictMcpConfig: true,
        tools: [],
        spawnClaudeCodeProcess: supervisedClaudeSpawn({
          cwd: directory,
          executable,
          nodeExecutable,
          wrapProcessLaunch: examination.wrapProcessLaunch,
          started: ({ exited }) => {
            engine.exited = exited;
          },
        }),
      },
    });
    try {
      for await (const message of query) {
        if (message.type !== "result") continue;
        result = message;
        break;
      }
    } catch (error) {
      failure = error;
    }
    // Without an answer, how it ended by itself decides what that shows.
    const exit =
      result || abortController.signal.aborted
        ? undefined
        : await engine.exited?.catch(() => undefined);
    query.close();
    if (exit) {
      if (exit.code === 0 && !exit.signal) failure = undefined;
      else {
        // Its supervisor passes a signal on as a shell does.
        const killed = Object.entries(constants.signals).find(([, n]) => exit.code === 128 + n);
        failure = new Error(`it ended with ${exit.signal ?? killed?.[0] ?? `code ${exit.code}`}`);
      }
    }
  } finally {
    signal.removeEventListener("abort", abort);
    abortController.abort();
    // Its home is removed next, so nothing of it may still be writing there.
    await engine.exited?.catch(() => undefined);
    await Promise.all([relay.close(), provider.close()]);
  }
  if (notes.otherHosts.size) return refused("it did not keep to the relay it was given");
  signal.throwIfAborted();
  if (!result) {
    if (failure === undefined) return refused("it ended without answering");
    throw failure;
  }
  const text = result.subtype === "success" && !result.is_error ? result.result : undefined;
  if (seen.served && text === answer) return { outcome: "passed" };
  if (seen.turnedAway === "credential")
    return refused("it did not use the placeholder it was given as its credential");
  if (seen.turnedAway === "path") return refused("it needs something the relay does not serve");
  if (text !== undefined)
    return refused(
      seen.served
        ? "it did not give the answer the relay returned"
        : "it did not send its model request through the relay it was given",
    );
  // Its own failure can have a passing cause, such as a full disk.
  throw new Error("it reported that its turn failed");
}

const claudeHome = (directory: string) => join(directory, "claude");

/** Where Claude exchanges and checks a sign-in. */
const signInHosts = ["platform.claude.com", "api.anthropic.com"] as const;
/**
 * The sign-in service takes its time on purpose. A start of Claude that ends
 * without waiting is seen to lose the answer, which would sign the person out.
 */
const signInServiceDelayMs = 3_000;
/** Ample for that, and short of all the time the check has. */
const examinedHoldMs = 10_000;
/** Longer than the check has: its own end of time says what it was doing. */
const renewalWaitMs = 60_000;

/**
 * Gives the installed Claude a made-up sign-in with a few minutes left and has
 * it renewed exactly as a real one is, against a stand-in for Claude's sign-in
 * service. Only the sign-in left on disk counts.
 */
async function examineRenewal(
  { directory, environment, notes, renewalHoldMs = examinedHoldMs, signal }: ClaudeRelayExamination,
  renewal: NonNullable<ClaudeRelayExamination["renewal"]>,
): Promise<WorkerEngineFinding> {
  notes.stage = "renewing a sign-in";
  const madeUp = () => "opensteer-stand-in-" + randomBytes(16).toString("base64url");
  const [accessToken, refreshToken, renewedToken] = [madeUp(), madeUp(), madeUp()];
  const scopes = ["user:inference", "user:profile"];
  const file = join(claudeHome(directory), ".credentials.json");
  let asked = false;
  const service = await startSignInServiceStandIn({
    hosts: signInHosts,
    answer(request, body, response) {
      if (request.method !== "POST" || !body.includes(refreshToken))
        return answerWithJson(response, 404, {});
      asked = true;
      setTimeout(
        () =>
          answerWithJson(response, 200, {
            token_type: "Bearer",
            access_token: renewedToken,
            refresh_token: madeUp(),
            expires_in: 8 * 60 * 60,
            scope: scopes.join(" "),
          }),
        signInServiceDelayMs,
      );
    },
    otherHost: (host) => notes.otherHosts.add(host),
  });
  try {
    await mkdir(claudeHome(directory), { recursive: true, mode: 0o700 });
    await writeFile(
      file,
      JSON.stringify({
        claudeAiOauth: {
          accessToken,
          refreshToken,
          expiresAt: Date.now() + 4 * 60_000,
          scopes,
          subscriptionType: "pro",
        },
      }),
      { mode: 0o600 },
    );
    const authority = join(directory, "stand-in.pem");
    await writeFile(authority, service.certificate, { mode: 0o600 });
    const surroundings = await examinedEngineEnvironment(directory, environment, {
      url: service.proxy,
      close: service.close,
    });
    const copy = await renewal(
      { ...surroundings, CLAUDE_CONFIG_DIR: claudeHome(directory) },
      { NODE_EXTRA_CA_CERTS: authority },
    );
    let failure: unknown;
    const outcome = await renewClaudeSignIn(
      file,
      { ...copy, holdMs: renewalHoldMs, finished: ({ error }) => (failure = error) },
      renewalWaitMs,
    );
    signal.throwIfAborted();
    if (outcome === "renewed") return { outcome: "passed" };
    // Its own failure can have a passing cause, such as a full disk.
    if (failure !== undefined) throw failure;
    return refused(
      asked
        ? "it asked for a renewed sign-in but did not save it"
        : "it did not renew a sign-in that was about to expire",
    );
  } finally {
    await service.close();
  }
}

/** The smallest streamed Messages API answer. */
function claudeAnswer(text: string) {
  const usage = { input_tokens: 1, output_tokens: 1 };
  return [
    {
      type: "message_start",
      message: {
        id: "msg_stand_in",
        type: "message",
        role: "assistant",
        model: "stand-in",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage,
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 1 },
    },
    { type: "message_stop" },
  ];
}
