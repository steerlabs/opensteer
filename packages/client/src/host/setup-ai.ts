import { aiPlanMakers, harnessCatalogEntry, planSignInOff } from "@opensteer/core";
import type { HarnessSetupMethod } from "@opensteer/protocol";
import type { EnvironmentSummary } from "./client.js";
import { addAccountComplete } from "./ai-accounts.js";
import { observedAccountConnection } from "./connection-usage.js";
import { placementAccountTitle } from "./model-catalog.js";
import type { ThreadPlacementOption } from "./thread-placement.js";

export const cloudAiSignIn =
  "Sign in once on your Cloud Computer. You can use these AI accounts for tasks there from any of your devices.";
/** Above the choices there: what to do, or that no plan can be signed in to and what works. */
export const cloudAiLead = (environment: Pick<EnvironmentSummary, "aiPlansOff">): string =>
  noPlanSignsIn(environment) ? planSignInOff : cloudAiSignIn;
/** Whether nobody can sign in there with a plan of any maker's: a key is all that is left. */
export function noPlanSignsIn({ aiPlansOff }: Pick<EnvironmentSummary, "aiPlansOff">): boolean {
  return aiPlansOff !== undefined && aiPlanMakers.every((maker) => aiPlansOff.includes(maker));
}
export const cloudAiAsleep = "Your Cloud Computer is asleep. Wake it to sign in to an AI.";
export const cloudAiOffline =
  "Your Cloud Computer is offline. In the desktop or mobile app, open Settings → Account → Cloud Computer to check startup or start Linux.";
/** The same in a browser, which has no Account settings of its own. */
export const cloudAiOfflineInBrowser =
  "Your Cloud Computer is offline. Open your Cloud Computer page on the Opensteer website to check its status.";

/**
 * A plan a person pays for, named the way they know it, and the engine and
 * source Opensteer runs it through. Setup never asks which engine: the plan
 * decides. API keys, cloud accounts and model servers are not plans and live
 * in Settings -> AI.
 */
export interface SetupPlan {
  /**
   * Whether a new Opensteer-made account of this source can take the plan's
   * own sign-in. Claude's subscription signs in only through the person's own
   * Claude Code, whose account Opensteer creates when it finds the CLI.
   */
  readonly addable: boolean;
  readonly driverKind: string;
  readonly featured: boolean;
  readonly id: string;
  readonly name: string;
  /** The lab whose mark the row wears. */
  readonly providerId: string;
  readonly sourceId: string;
  /** The engine that carries the plan on a computer without its own CLI. */
  readonly withoutCli?: Pick<SetupPlan, "addable" | "driverKind">;
}

export const setupPlans: readonly SetupPlan[] = [
  plan("claude", "Claude", "claude", "anthropic", "anthropic", { addable: false, featured: true }),
  plan("chatgpt", "ChatGPT", "codex", "openai", "openai", { featured: true }),
  plan("gemini", "Gemini", "antigravity", "google", "google", { featured: true }),
  plan("grok", "Grok", "grok", "xai", "xai", { featured: true }),
  plan("cursor", "Cursor", "cursor", "cursor", "cursor"),
  plan("copilot", "GitHub Copilot", "copilot", "github-copilot", "github-copilot", {
    addable: false,
    withoutCli: { addable: true, driverKind: "pi" },
  }),
  plan("meta", "Meta", "muse", "meta", "meta"),
  plan("kimi", "Kimi", "pi", "kimi-coding", "moonshot"),
];

function plan(
  id: string,
  name: string,
  driverKind: string,
  sourceId: string,
  providerId: string,
  options: Partial<Pick<SetupPlan, "addable" | "featured" | "withoutCli">> = {},
): SetupPlan {
  return {
    addable: options.addable ?? true,
    driverKind,
    featured: options.featured ?? false,
    id,
    name,
    providerId,
    sourceId,
    ...(options.withoutCli ? { withoutCli: options.withoutCli } : {}),
  };
}

/** What one plan row offers right now, read from live state. */
export type SetupPlanAction =
  | {
      readonly kind: "sign-in";
      readonly methodId: string | null;
      readonly placement: ThreadPlacementOption;
    }
  | { readonly kind: "add"; readonly environmentId: string }
  | {
      readonly detail?: string;
      readonly driverKind: string;
      readonly environmentId: string;
      readonly installUrl: string | null;
      readonly kind: "install";
      readonly manualCommand?: string;
      readonly status: "available" | "installing" | "failed";
    }
  | { readonly kind: "get"; readonly installUrl: string }
  /** An account of the plan is here but cannot run, and its engine said why. */
  | { readonly kind: "attention"; readonly detail: string }
  | { readonly kind: "working" };

export type SetupAiRow =
  | {
      readonly kind: "ready";
      /** Whose it is, where two accounts here share a plan and would read the same. */
      readonly account: string | null;
      readonly detail: string | null;
      readonly key: string;
      readonly name: string;
      readonly placement: ThreadPlacementOption;
      readonly providerId: string | null;
    }
  | {
      readonly action: SetupPlanAction;
      readonly kind: "plan";
      readonly key: string;
      readonly plan: SetupPlan;
    };

export interface SetupAiRows {
  /** Plans beyond the featured four, for the "More AI" sheet. */
  readonly more: readonly SetupAiRow[];
  /** What already works on this computer, then the featured plans. */
  readonly rows: readonly SetupAiRow[];
}

export interface SetupAiOptions {
  /**
   * True when this client can complete a loopback browser OAuth flow cleanly
   * (same computer as the Runner, or Desktop with loopback OAuth relay).
   * False on mobile or plain remote web browsers, where device code is better.
   */
  readonly preferBrowser?: boolean;
  /** `companyRefuses`: why the Home would add or sign in no account of the person's own. */
  readonly refused?: string | null;
}

/** What takes the plans' place where the Home refuses them all, with its reason. */
export const ownAi = "Your own AI";
/** Above the choices, in place of the sign-in asked for, when the company's account can be used. */
export const companyAi = (name: string): string => `${name} has set one up for you.`;

/**
 * The rows the AI step shows. Anything that already runs here comes first —
 * a signed-in CLI, a free model, a model server found on this computer — so
 * nothing the person already has is ever hidden behind "More". A plan with
 * no way to be offered here (its engine is not on this platform, or its sign-
 * in is not one this computer can run) is left out rather than shown dead.
 */
export function setupAiRows(
  placements: readonly ThreadPlacementOption[],
  environments: readonly EnvironmentSummary[],
  options?: SetupAiOptions,
): SetupAiRows {
  const local = placements.filter(
    (placement) => placement.environmentKind === "main" && placement.availability !== "disabled",
  );
  const ready = local.filter((placement) => placement.available && !placement.reportedSignedOut);
  const readyRows: SetupAiRow[] = ready.map((placement) => {
    const matched = setupPlans.find((candidate) => matches(candidate, placement));
    const shared =
      matched !== undefined && ready.filter((other) => matches(matched, other)).length > 1;
    return {
      account: shared ? placementAccountTitle(placement) : null,
      // An engine can also run on models of the person's own, with nobody signed in.
      detail:
        matched && observedAccountConnection(placement.observedConnections)
          ? "Signed in"
          : placement.source?.kind === "compatible-endpoint"
            ? "Running on this computer"
            : "Ready",
      key: `ready:${placement.harnessInstanceId}`,
      kind: "ready",
      name: matched?.name ?? placement.accountName,
      placement,
      providerId: matched?.providerId ?? null,
    };
  });
  const main = environments.find((environment) => environment.kind === "main") ?? null;
  const planRow = (candidate: SetupPlan): SetupAiRow | null => {
    // Every plan is an account of the person's own.
    if (options?.refused) return null;
    if (ready.some((placement) => matches(candidate, placement))) return null;
    // Left out like any plan with no way in here, so what stays reads as the whole list.
    if (main?.aiPlansOff?.includes(candidate.id)) return null;
    const offered = runnable(candidate, main);
    const action = planAction(offered, local, main, options);
    return action ? { action, key: `plan:${candidate.id}`, kind: "plan", plan: offered } : null;
  };
  const featured = setupPlans.filter(({ featured }) => featured).map(planRow);
  const more = setupPlans.filter(({ featured }) => !featured).map(planRow);
  return {
    more: more.filter((row): row is SetupAiRow => row !== null),
    rows: [...readyRows, ...featured.filter((row): row is SetupAiRow => row !== null)],
  };
}

function matches(candidate: SetupPlan, placement: ThreadPlacementOption): boolean {
  return (
    candidate.sourceId === placement.sourceId &&
    (candidate.driverKind === placement.driverKind ||
      candidate.withoutCli?.driverKind === placement.driverKind)
  );
}

/** The plan on the engine this computer can run it through. */
function runnable(candidate: SetupPlan, main: EnvironmentSummary | null): SetupPlan {
  const cli = main?.harnessDrivers.find(({ driverKind }) => driverKind === candidate.driverKind);
  return candidate.withoutCli && (!cli || cli.readiness === "unavailable")
    ? { ...candidate, ...candidate.withoutCli }
    : candidate;
}

function planAction(
  candidate: SetupPlan,
  local: readonly ThreadPlacementOption[],
  main: EnvironmentSummary | null,
  options?: SetupAiOptions,
): SetupPlanAction | null {
  const accounts = local.filter(
    (placement) =>
      placement.driverKind === candidate.driverKind && placement.sourceId === candidate.sourceId,
  );
  if (
    accounts.some(
      ({ availability, available }) =>
        availability === "preparing" || (availability === "runtime-check" && !available),
    )
  ) {
    return { kind: "working" };
  }
  const signIn = accounts.find(
    (placement) =>
      (placement.availability === "authentication-required" ||
        (placement.available && placement.reportedSignedOut)) &&
      placement.setupAvailable &&
      placement.harnessAuthenticationAllowed &&
      planSignInMethod(placement.setupMethods, options) !== undefined,
  );
  if (signIn) {
    return {
      kind: "sign-in",
      methodId: planSignInMethod(signIn.setupMethods, options) ?? null,
      placement: signIn,
    };
  }
  // Its engine answered: the reason is the row, never a wait.
  const failed = accounts.find(({ availability }) => availability === "unavailable");
  if (failed) return { detail: failed.detail, kind: "attention" };
  if (!main?.connected) return null;
  const driver = main.harnessDrivers.find(({ driverKind }) => driverKind === candidate.driverKind);
  if (!driver) return null;
  if (driver.readiness === "unavailable") {
    const entry = harnessCatalogEntry(candidate.driverKind);
    const installUrl =
      entry && "installed" in entry && entry.installed
        ? entry.installed.installUrl
        : entry?.runtime.shape === "installed"
          ? entry.runtime.installUrl
          : null;
    if (driver.install && driver.install.status !== "manual") {
      if (driver.install.status === "succeeded") return { kind: "working" };
      return {
        ...(driver.install.detail ? { detail: driver.install.detail } : {}),
        driverKind: candidate.driverKind,
        environmentId: main.id,
        installUrl,
        kind: "install",
        ...(driver.install.manualCommand ? { manualCommand: driver.install.manualCommand } : {}),
        status: driver.install.status,
      };
    }
    return installUrl ? { kind: "get", installUrl } : null;
  }
  // An account of this engine exists already but cannot sign in to the plan
  // from here: API-key-only accounts live in Settings -> AI, while a CLI with
  // no in-app setup methods at all (like Cursor's `agent login`) keeps its row
  // with the driver's sign-in guidance so installing it never vanishes.
  if (accounts.length > 0) {
    const needsManualSignIn = accounts.find(
      (placement) =>
        placement.availability === "authentication-required" &&
        placement.setupMethods.length === 0 &&
        placement.detail.trim().length > 0,
    );
    return needsManualSignIn ? { detail: needsManualSignIn.detail, kind: "attention" } : null;
  }
  if (!candidate.addable) return null;
  const source = driver.sources.find(({ sourceId }) => sourceId === candidate.sourceId);
  if (!source?.stateKinds.includes("isolated") || !addAccountComplete(source, {})) return null;
  if (!main.harnessAuthenticationAllowed || main.harnessDrivers.length === 0) {
    return null;
  }
  return { environmentId: main.id, kind: "add" };
}

/**
 * The plan's own way in: a browser or device sign-in, never a pasted key. An
 * account whose only ways in are keys is not a plan sign-in.
 *
 * When `preferBrowser` is true (local Mac or Desktop with loopback relay),
 * prefers a 1-click browser sign-in over a device code. Otherwise prefers a
 * device code so mobile and remote web users never hit a remote loopback wall.
 */
export function planSignInMethod(
  methods: readonly HarnessSetupMethod[],
  options?: SetupAiOptions,
): string | undefined {
  const candidates = methods.filter(
    (method) => method.kind !== "secret-input" && method.kind !== "local-import",
  );
  if (candidates.length === 0) return undefined;
  if (options?.preferBrowser) {
    return (candidates.find((method) => method.kind === "browser-code") ?? candidates[0])?.methodId;
  }
  return (candidates.find((method) => method.kind === "device-code") ?? candidates[0])?.methodId;
}
