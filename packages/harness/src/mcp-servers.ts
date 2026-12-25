import { once } from "node:events";
import { stripVTControlCharacters } from "node:util";
import { OpensteerError } from "@opensteer/core";
import { delay } from "@opensteer/shared/delay";
import { z } from "zod";
import {
  forwardLoopbackOAuthCallback,
  parseLoopbackOAuthAuthorizationUrl,
  validateLoopbackOAuthCallbackUrl,
} from "./loopback-oauth.js";
import { collectStreamText, spawnSupervised } from "./process-supervisor.js";
import type {
  HarnessAuthenticationResult,
  HarnessAuthenticationStart,
  HarnessProcessLaunch,
} from "./types.js";

const signInTimeoutMs = 10 * 60_000;
/** An engine that has the answer connects within this. Claude says nothing of one that was a no. */
const answeredTimeoutMs = 20_000;
/** The server names its page itself, so a browser is only ever sent to a web page. */
const pageSchema = z.url({ protocol: /^https?$/u }).max(2_048);

/** A sign-in to an MCP server as every engine does it: a page, and a browser that comes back. */
export interface McpServerSignIn {
  /** The server, as the person knows it. */
  readonly title: string;
  readonly page: string;
  /** Settles once the engine has the sign-in or gave up on it; `signal` ends the wait. */
  readonly ended: (signal: AbortSignal) => Promise<HarnessAuthenticationResult>;
  /** Lets the engine go. Called once, however the sign-in ends. */
  readonly close: () => Promise<void> | void;
}

const failed = (detail: string): HarnessAuthenticationResult => ({ detail, status: "failed" });

export const mcpSignInRefused = (title: string) => failed(`${title} did not accept the sign-in`);

/**
 * Waits for a person to sign in to an MCP server. The engine listens on its own computer for the
 * browser to come back; from any other device the person pastes the address it ended on, and the
 * engine gets it from here.
 */
export async function startMcpServerSignIn(
  signIn: McpServerSignIn,
): Promise<HarnessAuthenticationStart> {
  const { page, title } = signIn;
  const close = async () => signIn.close();
  if (!pageSchema.safeParse(page).success) {
    await close();
    throw new OpensteerError({
      code: "harness_error",
      message: `${title} gave a sign-in page that Opensteer can’t open`,
    });
  }
  const loopback = parseLoopbackOAuthAuthorizationUrl(page);
  const lifetime = new AbortController();
  const cut = Promise.withResolvers<HarnessAuthenticationResult>();
  const refused = () => cut.resolve(mcpSignInRefused(title));
  let timer = setTimeout(
    () => cut.resolve(failed("The sign-in was not finished in time")),
    signInTimeoutMs,
  );
  const finish = async () => {
    try {
      const ended = signIn
        .ended(lifetime.signal)
        .catch(() => failed(`The sign-in to ${title} stopped before it finished`));
      return await Promise.race([ended, cut.promise]);
    } finally {
      clearTimeout(timer);
      lifetime.abort();
      await close().catch(() => undefined);
    }
  };
  const result = finish();
  return {
    cancel: async () => {
      cut.resolve(failed("The sign-in was canceled"));
      await result;
    },
    challenge: {
      authorizationUrl: page,
      inputPrompt: "Paste the address your browser ended on",
      kind: "browser-code",
    },
    result,
    status: "pending",
    // One that returns to a page of the service's own needs nothing from the person.
    ...(loopback
      ? {
          submit: async (value: string) => {
            const callback = validateLoopbackOAuthCallbackUrl(loopback, value, {
              providerLabel: title,
            });
            // Turned away with the right address, the engine is done: no other could help.
            await forwardLoopbackOAuthCallback(callback, lifetime.signal).catch(refused);
            if (lifetime.signal.aborted) return;
            clearTimeout(timer);
            timer = setTimeout(refused, answeredTimeoutMs);
          },
        }
      : {}),
  };
}

/** What an engine's own command says of its servers. That one of them is down fails the command. */
export async function readMcpServerCommand<Schema extends z.ZodType>(
  launch: HarnessProcessLaunch,
  schema: Schema,
  signal: AbortSignal,
): Promise<z.output<Schema>> {
  const command = spawnSupervised({ ...launch, signal });
  const [answer, trouble] = await Promise.all([
    collectStreamText(command.stdout),
    collectStreamText(command.stderr),
    command.exited,
  ]);
  signal.throwIfAborted();
  let report: unknown;
  try {
    report = JSON.parse(answer);
  } catch {
    // Says why below.
  }
  const parsed = schema.safeParse(report);
  if (parsed.success) return parsed.data;
  const reason = lastLine(trouble);
  throw new OpensteerError({
    code: "harness_error",
    message: `The MCP servers could not be read${reason ? `: ${reason}` : ""}`,
  });
}

/** What a command said last, which is where one puts the reason it gave up. */
const lastLine = (output: string) =>
  stripVTControlCharacters(output)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("opensteer-process-supervisor:"))
    .at(-1)
    ?.slice(0, 300);

const outputTailChars = 32 * 1_024;
const pageTimeoutMs = 30_000;

/** The page a command printed, once the whole address is there. */
function printedPage(output: string): string | undefined {
  for (const [address] of output.matchAll(/https?:\/\/\S+(?=\s)/gu)) {
    if (URL.parse(address)?.searchParams.has("redirect_uri")) return address;
  }
  return undefined;
}

/** Signs in with an engine's own command, which prints the page and exits once it is over. */
export async function startMcpServerSignInCommand(
  launch: HarnessProcessLaunch,
  title: string,
  signal: AbortSignal,
): Promise<HarnessAuthenticationStart> {
  const command = spawnSupervised(launch);
  const close = () => command.terminate(250);
  const page = Promise.withResolvers<string>();
  const said = { stderr: "", stdout: "" };
  const heard = (["stderr", "stdout"] as const).map(async (name) => {
    const stream = command.child[name].setEncoding("utf8");
    stream.on("data", (text: string) => {
      said[name] = (said[name] + text).slice(-outputTailChars);
      const printed = printedPage(stripVTControlCharacters(said[name]));
      if (printed) page.resolve(printed);
    });
    await once(stream, "close");
  });
  const accepted = command.exited.then(({ code }) => code === 0);
  // Only what comes before the page is hurried: then it waits for the person.
  const starting = AbortSignal.any([signal, AbortSignal.timeout(pageTimeoutMs)]);
  const stop = () => void close().catch(() => undefined);
  starting.addEventListener("abort", stop, { once: true });
  if (starting.aborted) stop();
  const first = await Promise.race([page.promise, accepted]).finally(() =>
    starting.removeEventListener("abort", stop),
  );
  if (typeof first === "string") {
    return startMcpServerSignIn({
      close,
      ended: async () => ((await accepted) ? { status: "ready" } : mcpSignInRefused(title)),
      page: first,
      title,
    });
  }
  if (first) return { status: "ready" };
  signal.throwIfAborted();
  // Its last words can come after its exit does.
  await Promise.race([Promise.all(heard), delay(250)]);
  const reason = lastLine(said.stderr) ?? lastLine(said.stdout);
  throw new OpensteerError({
    code: "harness_error",
    message: `Couldn’t start the sign-in to ${title}${reason ? `: ${reason}` : ""}`,
  });
}
