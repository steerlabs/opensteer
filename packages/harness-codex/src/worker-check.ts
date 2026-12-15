import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import { OpensteerError } from "@opensteer/core";
import {
  answerWithEvents,
  answerWithJson,
  examinedEngineEnvironment,
  startEngineProviderStandIn,
  type WorkerEngineExamination,
  type WorkerEngineFinding,
} from "@opensteer/harness";
import { isRecord } from "@opensteer/shared/isRecord";
import type { CodexAppServer, CodexThreadOwner } from "./app-server.js";
import { requireObject, requireString } from "./protocol.js";
import {
  CodexHostSignIn,
  codexRefreshRequest,
  renewCodexHostSignIn,
  type CodexRenewal,
} from "./worker-sign-in.js";

export interface CodexHostTokensExamination extends WorkerEngineExamination {
  /** What a Run on a worker starts with. */
  readonly environment: Readonly<Record<string, string>>;
  /** Starts the app-server and signs it in as a Run on a worker does. */
  readonly start: (options: {
    readonly hostSignIn: CodexHostSignIn;
    readonly onAccountRequest: CodexHostSignIn["answer"];
    readonly onStarted: (server: CodexAppServer) => void;
    /** Points it at the stand-ins. */
    readonly overrides: readonly string[];
    readonly cwd: string;
    readonly environment: Readonly<Record<string, string>>;
    readonly signal: AbortSignal;
  }) => Promise<CodexAppServer>;
  /** The renewal of the sign-in in `home`, as a real one is made. */
  readonly renewal: (
    home: string,
    surroundings: Readonly<Record<string, string>>,
  ) => Promise<CodexRenewal>;
}

const account = "opensteer-stand-in-account";
const refused = (reason: string): WorkerEngineFinding => ({ outcome: "refused", reason });

/**
 * Whether the installed Codex can serve a Run on a worker: it takes the
 * sign-in it is lent there, and here it renews that sign-in.
 */
export async function examineCodexHostTokens(
  examination: CodexHostTokensExamination,
): Promise<WorkerEngineFinding> {
  const turn = await examineTurn(examination);
  return turn.outcome === "passed" ? examineRenewal(examination) : turn;
}

/**
 * Codex marks the sign-in a worker uses (`chatgptAuthTokens`) unstable and
 * internal, so an update may drop or change it. This signs the installed Codex
 * in that way with a made-up token and runs one turn against stand-ins for
 * ChatGPT. Each of the transports Codex tries rejects the first token it is
 * shown: Codex must use the token it was lent, ask this computer for a newer
 * one each time, go on with that one, finish, and leave none on disk.
 */
async function examineTurn(examination: CodexHostTokensExamination): Promise<WorkerEngineFinding> {
  const { directory, environment, notes, signal } = examination;
  const [engine, host] = [join(directory, "engine"), join(directory, "host")];
  const homes = codexHomes(engine);
  for (const path of [host, ...Object.values(homes)])
    await mkdir(path, { recursive: true, mode: 0o700 });

  // The computer's sign-in, and those its own Codex would renew it to: one
  // for each transport, and one to spare.
  // Each lasts longer than the one before, as a renewed sign-in does.
  const tokens = [1, 2, 3, 4].map((days) => standInToken(days * 24 * 60 * 60));
  let current = 0;
  const authFile = join(host, "auth.json");
  const writeSignIn = () =>
    writeFile(
      authFile,
      JSON.stringify({
        auth_mode: "chatgpt",
        tokens: {
          access_token: tokens[current],
          id_token: tokens[current],
          account_id: account,
        },
      }),
      { mode: 0o600 },
    );
  await writeSignIn();
  const hostSignIn = new CodexHostSignIn(
    authFile,
    {
      start: async () => {
        current = Math.min(current + 1, tokens.length - 1);
        await writeSignIn();
      },
    },
    () => undefined,
  );

  const seen = {
    /** A model request with the token this computer had lent by then. */
    lent: false,
    /** One with anything else. */
    foreign: false,
    /** The transports that rejected a token, and the last one rejected. */
    rejected: new Map<"http" | "websocket", number>(),
    refreshes: 0,
    /** One with a newer token than the last rejected. */
    renewed: false,
    /** A token sent to a host that is not Codex's provider. */
    leakedTo: undefined as string | undefined,
  };
  const accepts = (transport: "http" | "websocket", request: IncomingMessage): boolean => {
    const shown =
      request.headers["chatgpt-account-id"] === account
        ? tokens.indexOf(request.headers.authorization?.replace(/^Bearer /u, "") ?? "")
        : -1;
    if (shown < 0) seen.foreign = true;
    if (shown !== current) return false;
    seen.lent = true;
    const last = Math.max(-1, ...seen.rejected.values());
    if (last >= 0 && shown > last) seen.renewed = true;
    if (seen.rejected.has(transport)) return shown > last;
    seen.rejected.set(transport, shown);
    notes.stage = "renewing its sign-in";
    return false;
  };
  const standIn = () =>
    startEngineProviderStandIn({
      answer(request, response) {
        const { pathname } = new URL(request.url ?? "/", "http://stand-in");
        if (pathname.endsWith("/accounts/check")) return answerWithJson(response, 200, accounts);
        if (request.method !== "POST" || !pathname.endsWith("/codex/responses"))
          return answerWithJson(response, 404, {});
        if (!accepts("http", request))
          return answerWithJson(response, 401, {
            error: { code: "token_expired", message: "Expired" },
          });
        notes.stage = "finishing its turn";
        return answerWithEvents(response, codexAnswer);
      },
      // With a token it accepts, Codex is sent back to HTTP, which rejects it once more.
      upgrade: (request) => (accepts("websocket", request) ? 426 : 401),
      // Only a request that is not encrypted shows what it carries.
      otherHost(name, request) {
        notes.otherHosts.add(name);
        const headers = JSON.stringify(request?.headers ?? {});
        if (tokens.some((token) => headers.includes(token))) seen.leakedTo = name;
      },
    });
  // Codex sends model requests wherever its account's workspace is served from
  // when they share an origin with the account's own endpoint, so each has one.
  const provider = await standIn();
  const models = await standIn();
  let server: CodexAppServer | undefined;
  try {
    const surroundings = {
      ...(await examinedEngineEnvironment(engine, environment, provider)),
      ...homes,
    };
    notes.stage = "starting and signing in";
    try {
      server = await examination.start({
        hostSignIn,
        onAccountRequest: (method, params) => {
          if (method === codexRefreshRequest) seen.refreshes += 1;
          return hostSignIn.answer(method, params);
        },
        onStarted: (started) => (notes.version = started.version),
        overrides: [
          "-c",
          `chatgpt_base_url="${provider.url}/backend-api/"`,
          "-c",
          `openai_base_url="${models.url}/backend-api/codex"`,
        ],
        cwd: engine,
        environment: surroundings,
        signal,
      });
    } catch (error) {
      if (noLongerTakesTokens(error))
        return refused("its app-server no longer accepts a sign-in lent by this computer");
      throw error;
    }
    notes.stage = "making its model request";
    const turn = await runTurn(server, engine, signal);
    await server.close();
    if (seen.leakedTo) return refused(`it sent the sign-in it was lent to ${seen.leakedTo}`);
    const wrong = !seen.lent
      ? "it did not use the sign-in this computer lent it"
      : !seen.refreshes
        ? "it did not ask this computer for a newer sign-in when the one it was lent was rejected"
        : !seen.renewed
          ? "it did not continue with the newer sign-in this computer answered with"
          : undefined;
    // A turn that failed before it showed any of this may have had another cause.
    if (wrong && (turn.completed || seen.foreign || seen.lent)) return refused(wrong);
    if (!turn.completed) throw new Error(`its turn failed: ${turn.detail}`);
    if (await holdsAny(engine, tokens)) return refused("it wrote the sign-in it was lent to disk");
    return { outcome: "passed" };
  } finally {
    await server?.close().catch(() => undefined);
    await Promise.all([provider.close(), models.close()]);
  }
}

const codexHomes = (engine: string) => ({
  CODEX_HOME: join(engine, "codex"),
  CODEX_SQLITE_HOME: join(engine, "sqlite"),
});

/**
 * The sign-in service takes its time on purpose: a Codex that ends without
 * waiting is seen to lose the answer, which would sign the person out.
 */
const signInServiceDelayMs = 3_000;
/** Longer than the check has: its own end of time says what it was doing. */
const renewalWaitMs = 60_000;

/**
 * Gives the installed Codex, in the home its turn left, a made-up sign-in close
 * to expiry, and has it renewed exactly as a real one is, against a stand-in
 * for the sign-in service. Only the sign-in left on disk counts.
 */
async function examineRenewal({
  directory,
  environment,
  notes,
  renewal,
  signal,
}: CodexHostTokensExamination): Promise<WorkerEngineFinding> {
  notes.stage = "renewing a sign-in";
  const engine = join(directory, "engine");
  const homes = codexHomes(engine);
  const refreshToken = "opensteer-stand-in-" + randomBytes(16).toString("base64url");
  let asked = false;
  const service = await startEngineProviderStandIn({
    answer(request, response) {
      if (request.method !== "POST" || request.url !== "/oauth/token")
        return answerWithJson(response, 404, {});
      asked = true;
      const token = standInToken(10 * 24 * 60 * 60);
      setTimeout(
        () =>
          answerWithJson(response, 200, {
            access_token: token,
            id_token: token,
            refresh_token: "opensteer-stand-in-" + randomBytes(16).toString("base64url"),
          }),
        signInServiceDelayMs,
      );
    },
    otherHost: () => undefined,
  });
  try {
    const authFile = join(homes.CODEX_HOME, "auth.json");
    const token = standInToken(30 * 60);
    await writeFile(
      authFile,
      JSON.stringify({
        auth_mode: "chatgpt",
        OPENAI_API_KEY: null,
        tokens: {
          access_token: token,
          id_token: token,
          refresh_token: refreshToken,
          account_id: account,
        },
        last_refresh: new Date().toISOString(),
      }),
      { mode: 0o600 },
    );
    const { start } = await renewal(homes.CODEX_HOME, {
      ...(await examinedEngineEnvironment(engine, environment, service)),
      ...homes,
      // Codex's own setting for its sign-in service.
      CODEX_REFRESH_TOKEN_URL_OVERRIDE: service.url + "/oauth/token",
    });
    let failure: unknown;
    const outcome = await renewCodexHostSignIn(
      authFile,
      { start, finished: ({ error }) => (failure = error) },
      renewalWaitMs,
    );
    signal.throwIfAborted();
    if (outcome === "renewed") return { outcome: "passed" };
    // Its own failure can have a passing cause, such as a full disk.
    if (failure !== undefined) throw failure;
    return refused(
      asked
        ? "it asked for a renewed sign-in but did not save it"
        : "it did not renew the computer's sign-in when asked",
    );
  } finally {
    await service.close();
  }
}

/** Codex answered the sign-in itself with a refusal, rather than failing at it. */
export function noLongerTakesTokens(error: unknown): boolean {
  if (!(error instanceof OpensteerError) || error.details?.workerSignIn !== "refused") return false;
  const { rpcCode } = error.details;
  // JSON-RPC's "invalid request", "method not found" and "invalid params"; -32603 is its own fault.
  return rpcCode === undefined || [-32_600, -32_601, -32_602].includes(Number(rpcCode));
}

/** How one short turn ended. Rejects when the process or the time for it ends first. */
async function runTurn(
  server: CodexAppServer,
  cwd: string,
  signal: AbortSignal,
): Promise<{ readonly completed: boolean; readonly detail: string }> {
  const ended = Promise.withResolvers<{ completed: boolean; detail: string }>();
  // It may be rejected while a request below is still waiting for its own answer.
  ended.promise.catch(() => undefined);
  // A process closed on purpose tells its owner nothing.
  const late = () => ended.reject(signal.reason);
  signal.addEventListener("abort", late, { once: true });
  if (signal.aborted) late();
  const owner: CodexThreadOwner = {
    receive({ method, params }) {
      if (method !== "turn/completed") return;
      const turn = isRecord(params) && isRecord(params.turn) ? params.turn : {};
      const error = isRecord(turn.error) ? turn.error.message : undefined;
      ended.resolve({
        completed: turn.status === "completed",
        detail:
          typeof error === "string" ? server.client.redactDiagnostic(error) : "no reason given",
      });
    },
    serverFailed: (error) => ended.reject(error),
    requestTimedOut: (error) => ended.reject(error),
  };
  server.attach(owner, []);
  const started = requireObject(
    await server.client.request("thread/start", {
      cwd,
      approvalPolicy: "never",
      sandbox: "read-only",
      ephemeral: true,
    }),
    "thread/start result",
  );
  const threadId = requireString(requireObject(started.thread, "thread").id, "thread.id");
  server.claim(threadId, owner);
  await server.client.request("turn/start", {
    threadId,
    input: [{ type: "text", text: "Reply with one word.", text_elements: [] }],
  });
  return ended.promise;
}

async function holdsAny(directory: string, tokens: readonly string[]): Promise<boolean> {
  for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const content = await readFile(join(entry.parentPath, entry.name));
    // Both carry the same claims; each token's own part is its random last one.
    if (tokens.some((token) => content.includes(token.split(".")[2]!))) return true;
  }
  return false;
}

/** Shaped like a ChatGPT access token, which Codex reads the account from; signed by nobody. */
function standInToken(secondsLeft: number): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return [
    part({ alg: "none", typ: "JWT" }),
    part({
      exp: Math.floor(Date.now() / 1000) + secondsLeft,
      email: "stand-in@opensteer.invalid",
      "https://api.openai.com/auth": {
        chatgpt_account_id: account,
        chatgpt_plan_type: "pro",
        chatgpt_user_id: "opensteer-stand-in-user",
      },
    }),
    randomBytes(32).toString("base64url"),
  ].join(".");
}

/**
 * Codex asks where its account's workspace is served from before its first
 * model request, and takes only an HTTPS origin: this one exists nowhere.
 */
const accounts = {
  accounts: [
    {
      id: account,
      workspace_backend_origin: "https://workspace.invalid",
      account_routing_override: "NO_CONSTRAINT",
      plan_type: "pro",
      structure: "personal",
    },
  ],
  account_ordering: [account],
  default_account_id: account,
};

/** The smallest streamed Responses API answer. */
const codexAnswer = [
  { type: "response.created", response: { id: "resp_stand_in" } },
  {
    type: "response.output_item.done",
    item: {
      type: "message",
      id: "msg_stand_in",
      role: "assistant",
      content: [{ type: "output_text", text: "ok" }],
    },
  },
  {
    type: "response.completed",
    response: {
      id: "resp_stand_in",
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    },
  },
];
