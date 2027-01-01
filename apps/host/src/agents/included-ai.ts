import { join } from "node:path";
import {
  readPrivateFileText,
  replacePrivateFileAtomically,
} from "@opensteer/shared/atomicPrivateFile";
import { setTimeout as delay } from "node:timers/promises";
import {
  catalogDefaultModelSelection,
  HarnessIdSchema,
  IncludedGrant,
  includedAiModel,
  includedAiName,
  includedAiProvider,
  isFreeModel,
  unreadFreeModelLine,
  type EnvironmentId,
  type HarnessInstanceId,
} from "@opensteer/core";
import { personalDeploymentOwner, type OpensteerStore } from "@opensteer/database";
import type { RunnerRegistry } from "@opensteer/orchestration";
import {
  keyRenewalCapability,
  type HarnessInstanceCatalog,
  type HostBootstrapHarness,
} from "@opensteer/protocol";
import type { HarnessAuthenticationCoordinator } from "../identity/harness-authentication-coordinator.js";
import {
  harnessInspectionDefinition,
  inspectAndRecordHarnessCatalogs,
  type HarnessCatalogRecorder,
  type HarnessCatalogReconciliationOwner,
} from "./harness-catalogs.js";

export type Policy =
  | {
      readonly ended?: boolean;
      readonly ownKeyOnly?: boolean;
      readonly grant?: string;
      readonly expires?: number;
    }
  | undefined;

export function includedLease(value: string | undefined): Policy {
  if (value === undefined) return undefined;
  if (value === "key-only") return { ownKeyOnly: true, ended: true };
  if (value === "ended") return { ended: true };
  if (value === "waiting") return {};
  try {
    const parsed = IncludedGrant.parse(JSON.parse(value));
    const expires = Number(parsed.token.split(".")[3]) * 1000;
    if (expires > Date.now()) return { grant: value, expires };
  } catch {
    // A broken grant must never stand in for a deliberate wait for agreement.
  }
  return { ended: true, ownKeyOnly: true };
}

type LastAnswer = "personal" | "guest";
export type IncludedAccount = NonNullable<HostBootstrapHarness["includedAi"]>;

function samePolicy(left: Policy, right: Policy): boolean {
  return (
    !!left === !!right &&
    !!left?.grant === !!right?.grant &&
    left?.ended === right?.ended &&
    left?.ownKeyOnly === right?.ownKeyOnly
  );
}

function sameState(left: Policy, right: Policy): boolean {
  return (
    samePolicy(left, right) && left?.grant === right?.grant && left?.expires === right?.expires
  );
}

/** The installation remembers only who gets a guest catalogue. A copy or a move to a
 * different computer must ask again. Neither a lease nor a grant can come from disk. */
export async function loadHomeAiPolicy(
  main: EnvironmentId,
  home?: { dataDirectory: string; deploymentId: string; computerId: string },
) {
  const file = home && join(home.dataDirectory, "home-ai-policy");
  const marker = (answer: LastAnswer) =>
    JSON.stringify([home?.deploymentId, home?.computerId, answer]);
  const invalid = () => new Error("Unreadable computer classification");
  let saved = file
    ? await readPrivateFileText(file, 512, { invalid, exposed: invalid }).catch(() => undefined)
    : undefined;
  const last =
    saved === marker("personal") ? "personal" : saved === marker("guest") ? "guest" : undefined;
  const policy = homeAiPolicy(main, !!home, last);
  const remember = async (next: string) => {
    if (!file || saved === next) return;
    try {
      await replacePrivateFileAtomically(file, next);
      saved = next;
    } catch {
      // A missing cache must never prevent this lease. Try saving again at renewal.
      saved = undefined;
      console.warn("Could not remember this computer’s catalogue setting");
    }
  };
  return {
    ...policy,
    async beforeLease(lease: string | undefined, leased = false) {
      const prepared = policy.prepare(lease, leased);
      // A restart may use the more restrictive list right away. Only remember a
      // switch back to the personal list once the lease write has succeeded.
      if (lease !== undefined) await remember(marker("guest"));
      return {
        ...prepared,
        ...(lease === undefined ? { onRecorded: () => remember(marker("personal")) } : {}),
      };
    },
  };
}

export function homeAiPolicy(main: EnvironmentId, personalLinux: boolean, last?: LastAnswer) {
  let pending = personalLinux && last === undefined;
  let current = personalLinux && last === "guest" ? includedLease("key-only") : undefined;
  let reported = current;
  // A remembered guest starts key-only, and losing the lease also reports "ended".
  // Only prepare sees the Account's actual answer. Neither fallback should turn off a returning AI.
  let confirmedEnd = false;
  let reportedEnd = false;
  const policyFor = (id: string) => (id === main ? current : undefined);
  const revisit = new Set<HarnessInstanceId>();
  return {
    current: () => current,
    policyFor,
    includedAccount(id: string): IncludedAccount {
      if (id !== main || !personalLinux) return "removable";
      if (pending || managesIncluded(current)) return "managed";
      if (!current) return "removable";
      return confirmedEnd ? "ended" : "managed";
    },
    pending: (id?: string) => pending && (id === undefined || id === main),
    prepare(lease: string | undefined, leased = false) {
      confirmedEnd = personalLinux && (lease === "ended" || lease === "key-only");
      const next = personalLinux ? includedLease(lease) : undefined;
      const switching = !!next !== !!current;
      if (switching) pending = true;
      // While work can still run, a renewal can restrict it immediately but only a
      // recorded renewal can supply a new grant or bring free models back.
      // Held commands need the policy in place as soon as the lease write commits.
      if (leased && next?.grant) current ??= includedLease("ended");
      else if (leased && !next && current) current = includedLease("ended");
      else current = sameState(current, next) ? current : next;
      return { switching };
    },
    filter(id: EnvironmentId, catalog: HarnessInstanceCatalog) {
      if (pending && id === main) {
        // Keep the previous inventory whole. Reinspect after the first current answer.
        revisit.add(catalog.harnessInstanceId);
        return undefined;
      }
      if (!personalLinux || id !== main) return catalog;
      const shown = withoutFreeModels(catalog);
      if (shown !== catalog) revisit.add(catalog.harnessInstanceId);
      else if (catalog.status === "ready") revisit.delete(catalog.harnessInstanceId);
      return current ? shown : catalog;
    },
    receive(lease: string | undefined) {
      const previous = reported;
      const next = personalLinux ? includedLease(lease) : undefined;
      current = sameState(current, next) ? current : next;
      reported = current;
      const switched = pending || !!previous !== !!current;
      const refresh = switched ? [...revisit] : [];
      if (switched) revisit.clear();
      const changed = pending || !samePolicy(previous, current) || confirmedEnd !== reportedEnd;
      reportedEnd = confirmedEnd;
      pending = false;
      return { changed, refresh };
    },
  };
}

export function includedProfile(config: unknown): boolean {
  return (
    typeof config === "object" &&
    config !== null &&
    "includedAi" in config &&
    config.includedAi === true
  );
}

export const managesIncluded = (policy: Policy) => !!policy && !policy.ended;
export const availableIncluded = (policy: Policy) =>
  managesIncluded(policy) && !!policy?.grant && (policy.expires ?? 0) > Date.now();

interface Choice {
  readonly modelId: string;
  readonly providerId: string;
  readonly nativeModelId?: string | undefined;
  readonly description?: string | null | undefined;
}

const ownAi = "Sign in with your plan or add an API key in Settings → AI.";

export const includedWaiting = "Waiting for included AI. " + ownAi;

export function includedUnavailable(policy: Policy) {
  return policy?.ownKeyOnly
    ? "Included AI is unavailable. " + ownAi
    : "Included AI has ended. " + ownAi;
}

export function dispatchRefusal(
  policy: Policy,
  harness: { config: unknown; driverKind: string },
  selection: Choice,
  model?: Choice | null,
): string | undefined {
  const managed = includedProfile(harness.config);
  if (managed && (!policy || policy.ended)) return includedUnavailable(policy);
  if (managed && !availableIncluded(policy)) return includedWaiting;
  if ((managed || (policy && harness.driverKind === "opencode")) && !model)
    return "This AI isn’t available here. " + ownAi;
  for (const choice of [selection, model]) {
    if (
      choice &&
      ((choice.providerId === includedAiProvider) !== managed ||
        !allowModel(policy, choice.modelId, managed, choice.description) ||
        (choice.nativeModelId && !allowModel(policy, choice.nativeModelId, managed)))
    )
      return "This AI isn’t available here. " + ownAi;
  }
  return undefined;
}

export function allowModel(
  policy: Policy,
  modelId: string,
  included: boolean,
  description?: string | null,
) {
  if (included) return availableIncluded(policy) && modelId === includedAiModel;
  return (
    !policy ||
    (!isFreeModel({ modelId }) &&
      !modelId.endsWith("/big-pickle") &&
      description !== unreadFreeModelLine)
  );
}

/** Filter before saving. A ready catalog cannot have zero models. */
export function withoutFreeModels(catalog: HarnessInstanceCatalog): HarnessInstanceCatalog {
  if (catalog.status !== "ready") return catalog;
  const allowed = (m: Choice) =>
    allowModel({}, m.modelId, false, m.description) &&
    (!m.nativeModelId || allowModel({}, m.nativeModelId, false));
  const models = catalog.models.filter(allowed);
  const updates = catalog.updateRequiredModels ?? [];
  const updateRequiredModels = updates.filter(allowed);
  if (
    models.length === catalog.models.length &&
    updateRequiredModels.length === updates.length &&
    (!catalog.defaultAlias || allowed(catalog.defaultAlias)) &&
    (!catalog.lightModel || allowed(catalog.lightModel))
  )
    return catalog;
  if (models.length) {
    const { defaultAlias: _alias, lightModel: _light, ...rest } = catalog;
    return { ...rest, models, updateRequiredModels };
  }
  return {
    status: "unavailable",
    driverKind: catalog.driverKind,
    harnessInstanceId: catalog.harnessInstanceId,
    connections: catalog.connections,
    setupMethods: catalog.setupMethods,
    subProviders: [],
    models: [],
    detail: "Free OpenCode models aren’t offered on this computer.",
  };
}

interface Options {
  readonly store: OpensteerStore;
  readonly runners: RunnerRegistry;
  readonly authentication: HarnessAuthenticationCoordinator;
  readonly definitions: HarnessCatalogReconciliationOwner;
  readonly catalogs: HarnessCatalogRecorder;
  readonly environmentId: EnvironmentId;
  readonly isComputer: (
    owner: NonNullable<Awaited<ReturnType<typeof personalDeploymentOwner>>>,
  ) => Promise<boolean>;
  readonly current: () => Policy;
  readonly changed: () => void;
}

/**
 * One in-flight delivery per Home, only to the managed personal Linux Runner. The first on each
 * start of that Runner is a sign-in, which keeps its computer awake. Every key after it takes the
 * last one's place unseen, so an awake computer always holds a valid one and may still sleep.
 */
export function includedDelivery(options: Options) {
  const { store, environmentId, authentication, runners, current } = options;
  let busy = false;
  let again = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  /** The account, the Runner's start and the access the computer holds a key for. */
  let ready: string | undefined;
  /** What the delivery under way signs in to. */
  let signingIn: string | undefined;
  let renewalsFailed = 0;
  let signInsFailed = 0;
  /** A sign-in that failed, and when the next may keep the computer awake again. */
  let failed: { readonly identity: string; readonly until: number } | undefined;
  const deliver = async () => {
    const policy = current();
    const runner = runners.identityForEnvironment(environmentId);
    if (!policy?.grant || !runner?.modules.agents || runners.areAgentsStopped(environmentId))
      return;
    const same = () =>
      !closed &&
      current() === policy &&
      (policy.expires ?? 0) > Date.now() &&
      runners.identityForEnvironment(environmentId)?.connectionGeneration ===
        runner.connectionGeneration;
    const owner = await personalDeploymentOwner(store.database);
    if (!same()) return;
    if (!owner || !(await options.isComputer(owner))) throw new Error();
    const rows = await store.listHarnessInstances({ environmentIds: [environmentId] });
    const existing = rows.find(
      (row) =>
        !row.removedAt &&
        row.driverKind === "pi" &&
        row.sourceId === "anthropic" &&
        row.stateKind === "isolated" &&
        includedProfile(row.config),
    );
    if (!same()) return;
    const row =
      existing ??
      (await store.createHarnessInstance({
        config: { includedAi: true },
        driverKind: HarnessIdSchema.parse("pi"),
        environmentId,
        name: includedAiName,
        sourceId: "anthropic",
        stateKind: "isolated",
      }));
    if (!row.enabled || !same()) return;
    const signal = AbortSignal.timeout(30_000);
    const renews = runner.capabilities.includes(keyRenewalCapability);
    const { token: _token, ...access } = IncludedGrant.parse(JSON.parse(policy.grant));
    const life = renews ? runner.bootId : runner.connectionGeneration;
    const identity = JSON.stringify([row.id, row.runtimeRevision, life, access]);
    if (renews && ready === identity) {
      const { status } = await runners.manageHarnessAuthentication(
        environmentId,
        {
          action: "submit",
          driverKind: row.driverKind,
          harnessInstanceId: row.id,
          value: policy.grant,
        },
        signal,
        true,
      );
      if (same() && status !== "ready") throw new Error();
      return;
    }
    if (renews && failed?.identity === identity && Date.now() < failed.until) {
      retryAt(failed.until);
      return;
    }
    if (renews) signingIn = identity;
    const target = {
      environment: { id: environmentId, kind: "main" as const },
      harness: harnessInspectionDefinition(row),
    };
    if (ready !== identity) await options.definitions.syncDefinitions(environmentId, signal);
    if (!same()) return;
    const next = async () => {
      await delay(100, undefined, { signal });
      return (await authentication.read(target, signal)).authentication;
    };
    let state = (await authentication.ensure(target, signal, { methodId: "pi-api-key" }))
      .authentication;
    while (same() && state.status === "not-started") state = await next();
    if (!same()) return;
    if (state.status !== "pending" || state.challenge.kind !== "secret-input") throw new Error();
    state = (await authentication.submit(target, policy.grant, signal)).authentication;
    while (same() && state.status === "pending") state = await next();
    if (!same()) return;
    if (state.status !== "ready") throw new Error();
    if (ready === identity) return;
    const [catalog] = await inspectAndRecordHarnessCatalogs({
      catalogs: options.catalogs,
      environmentId,
      harnesses: [target.harness],
      runners,
      signal,
      fresh: true,
      expectedConnectionGeneration: runner.connectionGeneration,
    });
    if (!same()) return;
    if (catalog?.status !== "ready") throw new Error();
    const selection = catalogDefaultModelSelection(catalog);
    const preferences = await store.getExecutionPreferences(owner);
    if (same() && selection && !preferences.defaultModel && !preferences.history.length)
      await store.rememberExecutionChoice(owner, {
        selection: { environmentId, harnessInstanceId: row.id, modelSelection: selection },
        picked: true,
      });
    ready = identity;
    options.changed();
  };
  function retryAt(at: number) {
    clearTimeout(retry);
    if (!closed) retry = setTimeout(start, Math.max(0, at - Date.now()));
  }
  function start() {
    if (closed) return;
    clearTimeout(retry);
    if (busy) {
      again = true;
      return;
    }
    busy = true;
    signingIn = undefined;
    void deliver()
      .then(() => {
        if (signingIn === undefined) renewalsFailed = 0;
        else if (ready === signingIn) signInsFailed = 0;
      })
      .catch(() => {
        // A failed sign-in can carry the secret. Do not log it or hand it to the reporter.
        let wait = 15_000;
        if (signingIn === undefined) {
          // Trying again costs the computer nothing. If that doesn't help, a new sign-in may.
          if (++renewalsFailed >= 3) ready = undefined;
        } else {
          ready = undefined;
          // These keep it awake: soon they are too far apart for that.
          wait *= 2 ** Math.min(signInsFailed++, 8);
          failed = { identity: signingIn, until: Date.now() + wait };
        }
        if (current()?.grant) retryAt(Date.now() + wait);
      })
      .finally(() => {
        busy = false;
        if (again) {
          again = false;
          start();
        }
      });
  }
  return {
    /** The computer connected. */
    wake() {
      signInsFailed = 0;
      failed = undefined;
      start();
    },
    /** The lease was renewed, and with it the key. */
    renewed: start,
    close() {
      closed = true;
      clearTimeout(retry);
    },
  };
}
