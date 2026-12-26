// Plan names, quota buckets and the steps of a sign-in follow T3 Code's Copilot provider.
import type { CopilotClient, CreateSessionOptions } from "@microsoft/copilot-sdk";
import { OpensteerError } from "@opensteer/core";
import {
  type HarnessAuthenticationResult,
  type HarnessAuthenticationStart,
  type HarnessObservedUsage,
} from "@opensteer/harness";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { copilotError, type CopilotRuntime } from "./runtime.js";

type AdvanceSignIn = CopilotClient["rpc"]["account"]["authenticate"]["advance"];
type SignInStep = Awaited<ReturnType<AdvanceSignIn>>;

const planLabels: Readonly<Record<string, string>> = {
  access_pay_as_you_go: "Copilot Access",
  business: "Copilot Business",
  enterprise: "Copilot Enterprise",
  free: "Copilot Free",
  individual: "Copilot Pro",
  individual_max: "Copilot Max",
  individual_pro: "Copilot Pro+",
};

export interface CopilotAccount {
  /** False for an account whose plan includes no Copilot. */
  readonly allowed?: boolean;
  readonly canSignUp: boolean;
  readonly plan?: string;
  readonly quotaReset?: string;
}

export async function readCopilotAccount({ client }: CopilotRuntime): Promise<CopilotAccount> {
  const { authInfo } = await client.rpc.account.getCurrentAuth();
  const user = authInfo && "copilotUser" in authInfo ? authInfo.copilotUser : undefined;
  const plan =
    // Copilot Free goes by the name of the individual plan, which is Pro.
    user?.access_type_sku === "free_limited_copilot"
      ? planLabels.free
      : user?.copilot_plan
        ? planLabels[user.copilot_plan]
        : undefined;
  const quotaReset = user?.quota_reset_date_utc ?? user?.quota_reset_date;
  return {
    ...(user?.chat_enabled === undefined ? {} : { allowed: user.chat_enabled }),
    canSignUp: user?.can_signup_for_limited === true,
    ...(plan ? { plan } : {}),
    ...(quotaReset ? { quotaReset } : {}),
  };
}

/** Copilot also reports editor completions, which its CLI never spends. */
const quotaWindows = [
  { id: "premium_interactions", label: "monthly" },
  { id: "chat", label: "monthly chat" },
];

/** The allowances an account can run out of; a plan with none has no limits to show. */
export async function readCopilotUsage(
  { client }: CopilotRuntime,
  quotaReset: string | undefined,
): Promise<HarnessObservedUsage | undefined> {
  const { quotaSnapshots } = await client.rpc.account.getQuota({});
  const now = Date.now();
  let limitReached = false;
  const windows = quotaWindows.flatMap(({ id, label }) => {
    const quota = quotaSnapshots[id];
    // A plan that includes none of these would show as used up.
    if (!quota || quota.isUnlimitedEntitlement || quota.entitlementRequests === 0) return [];
    const usedPercent = Math.min(Math.max(100 - quota.remainingPercentage, 0), 100);
    if (
      usedPercent >= 100 &&
      !quota.usageAllowedWithExhaustedQuota &&
      !quota.overageAllowedWithExhaustedQuota
    )
      limitReached = true;
    // Older CLIs put the time of the reading in resetDate.
    const reset = [quota.resetDate, quotaReset].find((date) => date && Date.parse(date) > now);
    return [{ label, resetsAt: reset ? new Date(reset).toISOString() : null, usedPercent }];
  });
  return windows.length === 0
    ? undefined
    : { limitReached, observedAt: new Date(now).toISOString(), windows };
}

/** For helpers that need only their prompt: no tools, and nothing from the person's setup. */
export const isolatedCopilotSession = {
  enableConfigDiscovery: false,
  github: { fetchManagedSettings: true },
  hooks: { enableHostHooks: false, enableRepositoryHooks: false },
  instructions: { skipCustomInstructions: true },
  skills: { enabled: false },
  state: {
    enableCrossSessionStore: false,
    infiniteSessions: { enabled: false },
    memory: { enabled: false },
    skipEmbeddingRetrieval: true,
  },
  tools: { availableTools: [] },
} satisfies CreateSessionOptions;

/** Runs `use` in a conversation that is deleted again and starts none of the person's servers. */
export async function inIsolatedCopilotSession<T>(
  { client }: CopilotRuntime,
  options: CreateSessionOptions,
  use: (session: Awaited<ReturnType<CopilotClient["createSession"]>>) => Promise<T>,
): Promise<T> {
  const { servers } = await client.rpc.mcp.discover(
    options.workingDirectory ? { workingDirectory: options.workingDirectory } : {},
  );
  const session = await client.createSession({
    ...isolatedCopilotSession,
    ...options,
    mcp: { disabledServers: ["github-mcp-server", ...servers.map(({ name }) => name)] },
  });
  try {
    return await use(session);
  } finally {
    await session.disconnect().catch(() => undefined);
    await client.deleteSession(session.sessionId).catch(() => undefined);
  }
}

const signInTimeoutMs = 15 * 60_000;

/**
 * GitHub's device sign-in, run and stored by the CLI itself, so Opensteer never
 * sees a token. `plaintext` is the person's answer, given before the start, to
 * keeping the login in the CLI's own file on a computer without a keychain.
 */
export async function startCopilotSignIn(
  runtime: CopilotRuntime,
  options: { readonly plaintext: boolean; readonly signal: AbortSignal },
): Promise<HarnessAuthenticationStart> {
  const { client } = runtime;
  const { authenticate } = client.rpc.account;
  let flowId: string;
  let step: SignInStep;
  let replaces: boolean;
  try {
    replaces = await client.getAuthStatus().then(
      ({ authType }) => authType === "user",
      // A failed read may hide an account that has to be replaced.
      () => true,
    );
    ({ flowId } = await authenticate.begin({ kind: "gitHub", method: "device-code" }));
    step = await authenticate.advance({ flowId });
  } catch (error) {
    await runtime.close();
    throw copilotError(error, "GitHub Copilot could not start sign-in");
  }
  if (step.kind !== "device-code" || !step.verificationUri.startsWith("https://")) {
    await runtime.close();
    throw new OpensteerError({
      code: "harness_error",
      message:
        step.kind === "failed"
          ? signInFailure(step)
          : "GitHub Copilot did not return a sign-in code. Try again.",
    });
  }
  const finish = async (): Promise<HarnessAuthenticationResult> => {
    let next = await authenticate.advance({ flowId });
    if (next.kind === "plaintext-consent-required")
      next = await authenticate.advance({ allowPlaintext: options.plaintext, flowId });
    if (next.kind === "failed") return { detail: signInFailure(next), status: "failed" };
    if (next.kind !== "completed")
      return { detail: "GitHub Copilot could not finish sign-in. Try again.", status: "failed" };
    const { accountId } = next.account;
    // Copilot keeps using the account it had, and only a conversation can choose another.
    if (replaces)
      await inIsolatedCopilotSession(runtime, {}, (session) =>
        session.rpc.account.setActive({ accountId }),
      );
    return { status: "ready" };
  };
  const stopped = new Promise<HarnessAuthenticationResult>((settle) => {
    const cancelled = () => settle({ detail: "Sign-in was cancelled.", status: "failed" });
    if (options.signal.aborted) cancelled();
    else options.signal.addEventListener("abort", cancelled, { once: true });
    void runtime.exited.then(cancelled, cancelled);
  });
  const result = withTimeout(Promise.race([finish(), stopped]), signInTimeoutMs, {
    timeoutError: () => new Error("The sign-in expired"),
  })
    .catch((): HarnessAuthenticationResult => ({
      detail: "GitHub Copilot could not finish sign-in. Try again.",
      status: "failed",
    }))
    .finally(() => runtime.close());
  return {
    cancel: async () => {
      await authenticate.cancel({ flowId }).catch(() => undefined);
      await runtime.close();
    },
    challenge: {
      kind: "device-code",
      userCode: step.userCode,
      verificationUrl: step.verificationUri,
    },
    result,
    status: "pending",
  };
}

/** Most failures arrive as `other`, so only Copilot's text tells them apart. It is never shown. */
function signInFailure({ message, reason }: Extract<SignInStep, { kind: "failed" }>): string {
  if (reason === "storage-declined")
    return process.platform === "linux"
      ? "This computer has no keychain to keep the sign-in in. Sign in again and choose to keep it unencrypted, or add an account with a GitHub token."
      : "Copilot could not keep the sign-in in this computer's keychain. Unlock the keychain, then sign in again.";
  if (reason === "tenant-denied") return "Your company does not allow this sign-in.";
  if (/access_denied/iu.test(message)) return "The sign-in was declined on GitHub. Start again.";
  if (/expired/iu.test(message)) return "The sign-in expired. Start again.";
  if (
    reason === "github-verification-unavailable" ||
    /error sending request|request failed/iu.test(message)
  )
    return "GitHub Copilot could not reach GitHub. Check the connection, then start again.";
  return "GitHub Copilot could not finish sign-in. Start again.";
}

export async function signOutOfCopilot({ client }: CopilotRuntime): Promise<void> {
  const { authType } = await client.getAuthStatus();
  if (authType === "gh-cli")
    throw new OpensteerError({
      code: "conflict",
      message:
        "Copilot is using this computer's GitHub CLI sign-in. Run `gh auth logout` to end it everywhere, or sign in to Copilot to give it a login of its own.",
    });
  try {
    await client.rpc.account.logoutCurrent();
  } catch (error) {
    throw /keychain|keyring/iu.test(String(error))
      ? new OpensteerError({
          code: "harness_error",
          message:
            "Copilot cannot remove a sign-in on a computer without a keychain. Remove it from config.json in Copilot's folder (~/.copilot).",
        })
      : copilotError(error, "GitHub Copilot could not sign out");
  }
}
