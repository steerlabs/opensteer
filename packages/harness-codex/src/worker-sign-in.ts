import {
  keepSignInFresh,
  renewSignIn,
  signInRenewalCooldownMs,
  type HarnessWorkerSignInFailure,
  type RenewableSignIn,
  type SignInRenewalOutcome,
  type SignInRenewalResult,
} from "@opensteer/harness";
import { readPrivateFileText } from "@opensteer/shared/atomicPrivateFile";
import { isRecord } from "@opensteer/shared/isRecord";

/**
 * What the computer's ChatGPT sign-in lends a Run on a worker: the access
 * token and the workspace it is for. Opensteer never lends the renewable part,
 * though the file itself is in the home the worker shares.
 *
 * Claude is lent a placeholder and a relay on the computer instead. Codex
 * 0.162.0 and 0.177.4 could be given the same, which nothing here does yet: it
 * takes an unsigned token of the right shape, and sends its model requests to
 * a configured origin as long as the account endpoints have another. What it
 * would cost is a relay for WebSockets as well as HTTP, for the other account
 * endpoints, and for the workspace routing Codex otherwise does itself.
 */
export interface CodexHostTokens {
  readonly accessToken: string;
  readonly chatgptAccountId: string;
  readonly chatgptPlanType: string | null;
}

/** What reading the computer's sign-in found, a half-written file already retried. */
export type CodexHostSignInRead =
  | { readonly state: "signed-in"; readonly tokens: CodexHostTokens }
  | { readonly state: "signed-out" }
  | { readonly state: "unreadable" };

const notRenewedMessage =
  "The computer's Codex sign-in needed renewing during this run on a worker, and Codex on the computer did not renew it in time. Continue the conversation to run it on the computer instead. If it fails there too, sign in to Codex again in Settings → AI.";

/** The run's failure text when the computer's sign-in cannot serve it. Never a credential. */
export const codexHostSignInFailures = {
  signedOut: {
    message:
      "Codex is not signed in with ChatGPT on the computer, so this run on a worker could not use it. Sign in to Codex on the computer in Settings → AI, then continue the conversation.",
    signedOut: true,
  },
  notRenewed: {
    message: notRenewedMessage,
    signedOut: false,
    refused: true,
  },
  /** The same while Codex may still be renewing it: workers can be used again soon. */
  notRenewedYet: {
    message: notRenewedMessage,
    signedOut: false,
    refused: true,
    pauseMs: signInRenewalCooldownMs,
  },
  unreadable: {
    message:
      "Opensteer could not read the computer's Codex sign-in just now. Continue the conversation in a moment.",
    signedOut: false,
  },
  otherAccount: {
    message:
      "Codex on the computer is now signed in to a different ChatGPT account than this conversation started with, so Opensteer did not move the conversation to it. Continue it once Codex on the computer uses that account again.",
    signedOut: false,
  },
} as const satisfies Record<string, HarnessWorkerSignInFailure>;

/** A refresh Opensteer could not answer, and why, in its own words. */
export class CodexHostSignInError extends Error {
  readonly failure: HarnessWorkerSignInFailure;

  constructor(failure: HarnessWorkerSignInFailure) {
    super(failure.message);
    this.failure = failure;
  }
}

/** Codex's request for a newer access token than the one it was lent. */
export const codexRefreshRequest = "account/chatgptAuthTokens/refresh";

/** A sign-in being rewritten is read again after these pauses. */
const readPausesMs = [50, 150, 400] as const;
/** How long a starting Run waits on a renewal before leaving it to finish by itself. */
const renewalWaitMs = 60_000;
/**
 * The same for a refresh during a Run. Codex gives up on an answer after 10 s
 * and then reports only that it timed out, so Opensteer answers before that;
 * reading the file before and after takes up to 1.2 s more.
 */
const refreshWaitMs = 7_500;
/** A token with less than this left is not lent to a Run that could stay on the computer. */
const startingMarginMs = 5 * 60_000;
/** A token with less than this left is renewed before it is lent, so that a Run seldom asks. */
const lendingMarginMs = 60 * 60_000;

const pauseFor = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Reads the computer's ChatGPT sign-in, reading a file being rewritten again first. */
export async function readCodexHostSignIn(
  authFile: string,
  wait: (ms: number) => Promise<void> = pauseFor,
): Promise<CodexHostSignInRead> {
  for (let attempt = 0; ; attempt += 1) {
    const read = await readCodexHostSignInOnce(authFile);
    const pause = readPausesMs[attempt];
    if (read.state !== "unreadable" || pause === undefined) return read;
    await wait(pause);
  }
}

/** The computer's ChatGPT sign-in, or undefined when it holds none or cannot be read. */
export async function readCodexHostTokens(authFile: string): Promise<CodexHostTokens | undefined> {
  const read = await readCodexHostSignIn(authFile);
  return read.state === "signed-in" ? read.tokens : undefined;
}

async function readCodexHostSignInOnce(authFile: string): Promise<CodexHostSignInRead> {
  const invalid = () => new Error("Cannot read Codex sign-in");
  let text: string | undefined;
  try {
    text = await readPrivateFileText(authFile, 128 * 1024, { exposed: invalid, invalid });
  } catch {
    return { state: "unreadable" };
  }
  if (text === undefined) return { state: "signed-out" };
  let auth: unknown;
  try {
    auth = JSON.parse(text);
  } catch {
    return { state: "unreadable" };
  }
  if (!isRecord(auth) || (auth.auth_mode != null && auth.auth_mode !== "chatgpt"))
    return { state: "signed-out" };
  const tokens = auth.tokens;
  if (!isRecord(tokens) || typeof tokens.access_token !== "string" || !tokens.access_token)
    return { state: "signed-out" };
  const claims = jwtClaims(tokens.id_token)?.["https://api.openai.com/auth"];
  const account =
    typeof tokens.account_id === "string" && tokens.account_id
      ? tokens.account_id
      : isRecord(claims) && typeof claims.chatgpt_account_id === "string"
        ? claims.chatgpt_account_id
        : undefined;
  if (!account) return { state: "signed-out" };
  const plan =
    isRecord(claims) && typeof claims.chatgpt_plan_type === "string"
      ? claims.chatgpt_plan_type
      : null;
  return {
    state: "signed-in",
    tokens: { accessToken: tokens.access_token, chatgptAccountId: account, chatgptPlanType: plan },
  };
}

function jwtClaims(token: unknown): Record<string, unknown> | undefined {
  if (typeof token !== "string") return undefined;
  const payload = token.split(".")[1];
  if (!payload) return undefined;
  try {
    const claims: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return isRecord(claims) ? claims : undefined;
  } catch {
    return undefined;
  }
}

function expiry(accessToken: string): number | undefined {
  const exp = jwtClaims(accessToken)?.exp;
  return typeof exp === "number" ? exp * 1000 : undefined;
}

function expired(accessToken: string): boolean {
  const expiresAt = expiry(accessToken);
  return expiresAt !== undefined && expiresAt <= Date.now();
}

/** Whether a token may expire during a Run. One that names no expiry is lent as it is. */
function expiresSoon(accessToken: string, now: number): boolean {
  const expiresAt = expiry(accessToken);
  if (expiresAt === undefined) return false;
  // A short-lived token would otherwise be renewed for every Run.
  const iat = jwtClaims(accessToken)?.iat;
  const life = typeof iat === "number" ? expiresAt - iat * 1000 : Infinity;
  return expiresAt - now < Math.min(lendingMarginMs, life / 2);
}

/** Whether a token can still serve a Run that is about to start. */
export function codexTokenUsable(accessToken: string, now = Date.now()): boolean {
  const expiresAt = expiry(accessToken);
  return expiresAt === undefined || expiresAt - now > startingMarginMs;
}

/** How the computer's own Codex renews its sign-in. */
export interface CodexRenewal {
  /** Settles when that Codex has finished. Stopped only once `givenUp` aborts. */
  readonly start: (givenUp: AbortSignal) => Promise<void>;
  readonly finished?: (result: SignInRenewalResult) => void;
}

async function readRenewable(authFile: string): Promise<RenewableSignIn | undefined> {
  const accessToken = (await readCodexHostTokens(authFile))?.accessToken;
  return accessToken === undefined
    ? undefined
    : { credential: accessToken, expiresAt: expiry(accessToken) };
}

/** Has the computer's own Codex renew its sign-in, through the sign-in's one coordinator. */
export function renewCodexHostSignIn(
  authFile: string,
  renewal: CodexRenewal,
  waitMs: number,
): Promise<SignInRenewalOutcome> {
  return renewSignIn(authFile, { ...renewal, read: () => readRenewable(authFile), waitMs });
}

/**
 * Supplies a worker's app-server with the computer's current sign-in, and on
 * its refresh request returns a newer one: the one the computer's own Codex
 * has already written, or the one it writes when asked to renew. Nothing here
 * renews a sign-in or writes the file. The worker's engine is given only the
 * access token, in memory; the sign-in file stays in the shared home, which
 * the worker mounts, and that engine is pointed away from it.
 */
export class CodexHostSignIn {
  readonly #authFile: string;
  readonly #renewal: CodexRenewal;
  readonly #secret: (value: string) => void;
  #lent: string | undefined;
  #account: string | undefined;

  constructor(authFile: string, renewal: CodexRenewal, secret: (value: string) => void) {
    this.#authFile = authFile;
    this.#renewal = renewal;
    this.#secret = secret;
  }

  async current(): Promise<CodexHostTokens> {
    const read = await readCodexHostSignIn(this.#authFile);
    if (read.state !== "signed-in" || !expiresSoon(read.tokens.accessToken, Date.now()))
      return this.#lend(read);
    await this.#renewWithin(renewalWaitMs);
    const after = await readCodexHostSignIn(this.#authFile);
    // Unrenewed, the token read before is still good until it expires.
    const usable = after.state === "unreadable" ? read : after;
    if (usable.state === "signed-in" && expired(usable.tokens.accessToken))
      throw new CodexHostSignInError(codexHostSignInFailures.notRenewed);
    return this.#lend(usable);
  }

  /**
   * Keeps the sign-in from expiring until the returned function is called. A
   * refresh during a Run is then answered from disk at once: Codex gives up on
   * one within seconds, which a renewal can exceed.
   */
  keepFresh(): () => void {
    return keepSignInFresh(this.#authFile, {
      read: () => readRenewable(this.#authFile),
      due: ({ credential }) => expiresSoon(credential, Date.now()),
      renew: () => this.#renewWithin(renewalWaitMs),
    });
  }

  #renewWithin(waitMs: number) {
    return renewCodexHostSignIn(this.#authFile, this.#renewal, waitMs);
  }

  /** Answers a worker's app-server's requests about its account; any other is refused. */
  readonly answer = (method: string, params: unknown): Promise<unknown> | undefined =>
    method === codexRefreshRequest ? this.refreshed(params) : undefined;

  /** The answer to `account/chatgptAuthTokens/refresh`. */
  async refreshed(params?: unknown): Promise<CodexHostTokens> {
    const previous = isRecord(params) ? params.previousAccountId : undefined;
    // The engine's own account is the one this Run started with; anything else is refused.
    if (typeof previous === "string" && this.#account !== undefined && previous !== this.#account)
      throw new CodexHostSignInError(codexHostSignInFailures.otherAccount);
    // One that has expired would only be asked about again.
    const useless = (read: CodexHostSignInRead) =>
      read.state === "signed-in" &&
      (read.tokens.accessToken === this.#lent || expired(read.tokens.accessToken));
    const read = await readCodexHostSignIn(this.#authFile);
    if (!useless(read)) return this.#lend(read);
    const outcome = await this.#renewWithin(refreshWaitMs);
    const after = await readCodexHostSignIn(this.#authFile);
    if (useless(after))
      throw new CodexHostSignInError(
        codexHostSignInFailures[outcome === "pending" ? "notRenewedYet" : "notRenewed"],
      );
    return this.#lend(after);
  }

  #lend(read: CodexHostSignInRead): CodexHostTokens {
    if (read.state === "signed-out")
      throw new CodexHostSignInError(codexHostSignInFailures.signedOut);
    if (read.state === "unreadable")
      throw new CodexHostSignInError(codexHostSignInFailures.unreadable);
    const { tokens } = read;
    if (this.#account !== undefined && tokens.chatgptAccountId !== this.#account)
      throw new CodexHostSignInError(codexHostSignInFailures.otherAccount);
    this.#secret(tokens.accessToken);
    this.#lent = tokens.accessToken;
    this.#account = tokens.chatgptAccountId;
    return tokens;
  }
}
