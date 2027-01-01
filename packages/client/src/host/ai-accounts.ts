import {
  acpAgents,
  compareEngineRevisions,
  acpAgentId,
  acpKeyVariable,
  acpModelList,
  harnessCatalogEntry,
  harnessDisplayRank,
  harnessDriverLabel,
  isLoopbackHostname,
  type HarnessAccentColor,
} from "@opensteer/core";
import type {
  HarnessInstallation,
  HarnessInstallState,
  HarnessObservedConnection,
  HarnessSourceDescriptor,
  HarnessSourceField,
  HostApiCommandInput,
} from "@opensteer/protocol";
import { parseHttpEndpointBaseUrl } from "@opensteer/shared/httpEndpoint";
import { accountDisplayName, addressBefore, nextAccountName } from "./account-name.js";
import type { EnvironmentSummary, HarnessSummary } from "./client.js";
import { describeConnectionUsage, observedAccountConnection } from "./connection-usage.js";
import { mutationIdempotencyKey } from "./host-session-client.js";
import {
  isModelServerSource,
  normalizeServerAddress,
  serverAccountName,
  serverAddressProblem,
} from "./model-servers.js";

type HarnessCatalog = EnvironmentSummary["harnessCatalogs"][number];

export interface AiEngineAction {
  readonly danger?: boolean;
  readonly id:
    | "add-connection"
    | "make-default"
    | "models"
    | "refresh-models"
    | "remove"
    | "rename"
    | "sign-in"
    | "sign-out"
    | "toggle-enabled";
  readonly label: string;
}

/**
 * Whether the provider refused an account this computer still holds credentials for: its catalog
 * reads ready, and only signing in again helps.
 */
export function signInExpired(profile: HarnessSummary, catalog: HarnessCatalog | undefined) {
  return (
    catalog?.status === "ready" &&
    !profile.includedAi &&
    profile.reportedSignedOut === true &&
    profile.refused === undefined
  );
}

function includedUnavailable(profile: HarnessSummary) {
  return profile.includedAi === "ended" || profile.includedAi === "removable";
}

/** Whether new work starts on it. One the company rules out keeps the mark, and gets none. */
export function isDefaultAccount(profile: HarnessSummary): boolean {
  return profile.isDefault && profile.refused === undefined && !includedUnavailable(profile);
}

/** Whether a sign-in is the person's to do. The company signs its own in, and may rule theirs out. */
function theirsToSignIn(profile: HarnessSummary) {
  return !profile.company && !profile.includedAi && profile.refused === undefined;
}

/** It waits for the person to sign in. */
export function waitsForSignIn(profile: HarnessSummary, catalog: HarnessCatalog | undefined) {
  return catalog?.status === "authentication-required" && theirsToSignIn(profile);
}

function needsSignIn(profile: HarnessSummary, catalog: HarnessCatalog | undefined) {
  return (
    waitsForSignIn(profile, catalog) || (theirsToSignIn(profile) && signInExpired(profile, catalog))
  );
}

/** How a computer's accounts are, in one line: "5 connected · 2 need sign-in". */
export interface AiAccountsSummary {
  /** Whether an account here waits for the person to sign in. */
  readonly attention: boolean;
  readonly label: string;
}

export function aiAccountsSummary(
  environment: EnvironmentSummary,
  harnesses: readonly HarnessSummary[],
): AiAccountsSummary {
  let connected = 0;
  let expired = 0;
  let unsigned = 0;
  for (const profile of harnesses) {
    if (profile.environmentId !== environment.id || !profile.enabled) continue;
    if (profile.refused !== undefined || includedUnavailable(profile)) continue;
    const catalog = environment.harnessCatalogs.find(
      ({ harnessInstanceId }) => harnessInstanceId === profile.id,
    );
    if (signInExpired(profile, catalog)) expired += 1;
    else if (waitsForSignIn(profile, catalog)) unsigned += 1;
    else if (catalog?.status === "ready") connected += 1;
  }
  const waiting = expired + unsigned;
  const parts = [
    connected > 0 ? `${connected} connected` : null,
    waiting === 0
      ? null
      : unsigned === 0
        ? `${expired} ${expired === 1 ? "sign-in" : "sign-ins"} expired`
        : `${waiting} ${waiting === 1 ? "needs" : "need"} sign-in`,
  ].filter((part) => part !== null);
  return { attention: waiting > 0, label: parts.join(" · ") || "No accounts connected" };
}

const companyAccountActions: ReadonlySet<AiEngineAction["id"]> = new Set([
  "make-default",
  "refresh-models",
  "toggle-enabled",
]);

/** What is left to do with one's own account the Home rules out: its name, and taking it away. */
const refusedAccountActions: ReadonlySet<AiEngineAction["id"]> = new Set([
  "remove",
  "rename",
  "sign-out",
]);

/**
 * Which controls one account row offers: at most one primary button, with
 * everything else behind the row's overflow menu so a row never becomes a
 * toolbar.
 */
export function aiEngineActions({
  catalog,
  environment,
  profile,
  setupOpenable,
  source = null,
}: {
  readonly catalog: HarnessCatalog | undefined;
  readonly environment: EnvironmentSummary;
  readonly profile: HarnessSummary;
  /** Whether this surface can open the sign-in dialog for this profile. */
  readonly setupOpenable: boolean;
  readonly source?: HarnessSourceDescriptor | null;
}): { readonly menu: readonly AiEngineAction[]; readonly primary: AiEngineAction | null } {
  const allowed = environment.harnessAuthenticationAllowed;
  if (profile.includedAi) {
    const menu: AiEngineAction[] = [];
    if (allowed && includedUnavailable(profile)) {
      if (profile.includedAi === "ended" && profile.enabled)
        menu.push({ id: "toggle-enabled", label: "Turn off" });
      if (environment.connected) menu.push({ danger: true, id: "remove", label: "Remove" });
    }
    return { menu, primary: null };
  }
  const signIn = needsSignIn(profile, catalog);
  // Neither a sign-in nor another look helps an account that the Home rules out.
  const live = allowed && profile.enabled && environment.connected && profile.refused === undefined;
  const setupReady =
    live && setupOpenable && catalog !== undefined && catalog.setupMethods.length > 0;
  // A server that is stopped or unreachable reports an error, and signing in
  // again cannot start it: the way forward is to check it and try again.
  const retry =
    live && (catalog?.status === "error" || catalog?.status === "unavailable")
      ? ({ id: "refresh-models", label: "Try again" } as const)
      : null;
  const configurable = live && source?.modelSettings === true && catalog?.status === "ready";
  // Setup leads only when typing a context size would make a model usable; one
  // that can't be fixed from here (not loaded, no tools) is the server's to fix.
  const stuck = configurable && catalog.models.some((model) => model.needsContextWindow);
  // Saved limits stay in view while the server is re-read or its computer is
  // offline, though nothing can be changed or chosen until it answers.
  const saved = Object.keys(profile.modelSettings ?? {}).length > 0;
  const checkAgain =
    live && signIn && catalog?.setupMethods.length === 0
      ? ({ id: "refresh-models", label: "Try again" } as const)
      : null;
  const menu: AiEngineAction[] = [];
  // A working account can be signed in again at any time, before its sign-in runs out or to move
  // it to another one, rather than only once the provider has refused it.
  if (setupReady && !signIn && catalog.status === "ready") {
    menu.push({ id: "sign-in", label: "Sign in again" });
  }
  if (live && retry === null && checkAgain === null) {
    menu.push({ id: "refresh-models", label: "Refresh models" });
  }
  if ((configurable || saved) && !stuck) {
    menu.push({ id: "models", label: "Models" });
  }
  if (allowed && profile.enabled && !profile.isDefault) {
    menu.push({ id: "make-default", label: "Make default" });
  }
  // "Add connection" is an offer to add a second account beside the ones the
  // Runner already reports. It exists only where the catalog advertises a
  // setup method for a connection slot nothing is sitting in yet; an engine
  // that reports one account and no spare slot has nothing to add.
  const hasEmptyConnectionSlot =
    catalog !== undefined &&
    catalog.setupMethods.some(
      (method) =>
        method.connectionSlot !== undefined &&
        !catalog.connections.some(
          (connection) => connection.connectionSlot === method.connectionSlot,
        ),
    );
  if (setupReady && !signIn && hasEmptyConnectionSlot) {
    menu.push({ id: "add-connection", label: "Add connection" });
  }
  if (
    profile.enabled &&
    allowed &&
    environment.connected &&
    catalog?.connections.some(
      (connection) => connection.status === "connected" && connection.logoutSupported,
    )
  ) {
    menu.push({ id: "sign-out", label: "Sign out" });
  }
  if (allowed) {
    menu.push({ id: "rename", label: "Rename" });
    menu.push({ id: "toggle-enabled", label: profile.enabled ? "Turn off" : "Turn on" });
    if (environment.connected) {
      menu.push({ danger: true, id: "remove", label: "Remove" });
    }
  }
  // The company signs its account in and names it; whether it is on, and the default, stay the
  // person's.
  if (profile.company)
    return {
      menu: menu.filter(({ id }) => companyAccountActions.has(id)),
      primary: retry ?? checkAgain,
    };
  if (profile.refused !== undefined)
    return { menu: menu.filter(({ id }) => refusedAccountActions.has(id)), primary: null };
  return {
    menu,
    primary:
      setupReady && signIn
        ? { id: "sign-in", label: signInExpired(profile, catalog) ? "Sign in again" : "Sign in" }
        : stuck
          ? { id: "models", label: "Set up models" }
          : (retry ?? checkAgain),
  };
}

/** One engine on one work location, with every account of it. */
export interface EngineGroup {
  readonly addable: boolean;
  readonly driverKind: string;
  readonly engineName: string;
  readonly install: HarnessInstallState | null;
  readonly installation: HarnessInstallation | null;
  /** The Runner's own copy. A separate CLI can also be in use for the machine's account. */
  readonly managedRuntime?: { readonly version: string; readonly label: string };
  readonly profiles: readonly HarnessSummary[];
  /** The sources a new, private account here may be added for. */
  readonly sources: readonly HarnessSourceDescriptor[];
  /**
   * Why this work location cannot run this engine, in the Runner's own words —
   * an engine the product does not ship that the person has not installed, for
   * instance. Null when the Runner advertises the engine as usable.
   */
  readonly unavailableReason: string | null;
}

/**
 * The engines a work location offers, whether or not an account exists for
 * them yet: every product engine the Runner advertises, plus any driver an
 * existing account still names. A product engine the Runner cannot run, such
 * as one whose CLI is not installed, stays listed with the Runner's reason, so
 * the person learns how to make it runnable. An unavailable driver the
 * product no longer names is skipped unless an account of it still exists.
 */
export function engineGroups(
  environment: EnvironmentSummary,
  profiles: readonly HarnessSummary[],
  /** `companyRefuses`: why the Home would add no account here. */
  refused: string | null = null,
): EngineGroup[] {
  const kinds = new Set<string>();
  for (const driver of environment.harnessDrivers) {
    if (
      driver.readiness !== "unavailable" ||
      driver.installation ||
      harnessCatalogEntry(driver.driverKind)
    )
      kinds.add(driver.driverKind);
  }
  for (const profile of profiles) kinds.add(profile.driverKind);
  const canAddAccounts =
    refused === null &&
    environment.harnessAuthenticationAllowed &&
    environment.connected &&
    (environment.harnessDrivers.length > 0 || environment.kind === "managed");
  return [...kinds]
    .sort((left, right) => harnessDisplayRank(left) - harnessDisplayRank(right))
    .map((driverKind) => {
      const advertised = environment.harnessDrivers.find(
        (driver) => driver.driverKind === driverKind,
      );
      // A new account is always a private one, so only sources that allow a
      // private sign-in are on offer; an ambient-only source is the CLI's own.
      // A model server is added under Model servers, where it is found.
      const sources =
        advertised && advertised.readiness !== "unavailable"
          ? advertised.sources.filter(
              (source) => source.stateKinds.includes("isolated") && !isModelServerSource(source),
            )
          : [];
      const managed =
        advertised?.readiness === "unavailable" ? undefined : advertised?.managedRuntime;
      return {
        addable: canAddAccounts && sources.length > 0,
        driverKind,
        engineName: harnessDriverLabel(driverKind),
        install: advertised?.install ?? null,
        installation: advertised?.installation ?? null,
        ...(managed
          ? {
              managedRuntime: {
                version: managed.version,
                label:
                  managed.kind === "bundled"
                    ? "Included with Opensteer"
                    : "Kept up to date by Opensteer",
              },
            }
          : {}),
        sources,
        // The default first, as the picker lists it; the rest keep the Host's
        // creation order so a rename never moves an account.
        profiles: profiles
          .filter((profile) => profile.driverKind === driverKind)
          .sort((left, right) => Number(right.isDefault) - Number(left.isDefault)),
        unavailableReason: advertised?.readiness === "unavailable" ? advertised.reason : null,
      };
    });
}

/**
 * Whether this person can change an engine's installation on this work
 * location: the computer is online, and the person manages its engines. Anything less shows the
 * state with no control.
 */
export function engineUpdatesAllowed(
  environment: Pick<EnvironmentSummary, "connected" | "harnessAuthenticationAllowed">,
): boolean {
  return environment.connected && environment.harnessAuthenticationAllowed;
}

/**
 * A version as a person reads it: a build hash or build metadata after the
 * release number says nothing they can act on. A pre-release tag stays.
 */
export function shortEngineVersion(version: string): string {
  return version.replace(/\+.*$/u, "").replace(/-(?=[0-9a-f]*\d)[0-9a-f]{6,}$/iu, "");
}

/**
 * Green when nothing needs doing, the accent when there is something new or in
 * progress, red when a step failed, and quiet when Opensteer cannot say.
 */
export type EngineTone = "accent" | "bad" | "ok" | "quiet";

/** A step Opensteer takes when the person asks. */
export interface EngineAction {
  readonly kind: "install" | "update";
  readonly label: string;
  /** The label with the engine and version it acts on, for assistive technology. */
  readonly accessibleLabel: string;
  /** Something new is waiting or a step failed; otherwise it is an offer. */
  readonly prominent: boolean;
}

/** How to do it by hand, where Opensteer can't or didn't. */
export interface EngineManualStep {
  /** What reveals it: "How to update" or "How to install". */
  readonly label: string;
  /** What to do, before the command when there is one. */
  readonly lead: string;
  readonly command: string | null;
  /** Where the engine's makers explain it, when there is no command to run. */
  readonly url: string | null;
  /** Shown without asking, as beside a step that failed. */
  readonly open: boolean;
}

/**
 * An engine's one status line: its state in a few words, the one version in
 * use, and at most one step. A copy the person installed is the one they can
 * act on, so it is the one shown when Opensteer also keeps its own.
 */
export interface EngineStatus {
  /** "Up to date", "Update available", "Updating to 2.1.350…". Null when the version says all. */
  readonly label: string | null;
  readonly tone: EngineTone;
  /** Shortened, and "2.1.348 → 2.1.350" while an update is offered. */
  readonly version: { readonly current: string; readonly next: string | null } | null;
  /** The version exactly as reported, when shortening it dropped something. */
  readonly fullVersion: string | null;
  /** Installing or updating, here or on the computer. */
  readonly working: boolean;
  readonly action: EngineAction | null;
  readonly manual: EngineManualStep | null;
  /** The Runner's sentence when it says more than the label, or why a step failed. */
  readonly detail: string | null;
  /** Why updating matters for its models, said once. */
  readonly modelHint: string | null;
}

/** Whether the engine is installed here, or only something this computer could install. */
export function engineInstalled(engine: EngineGroup): boolean {
  return (
    engine.profiles.length > 0 ||
    engine.unavailableReason === null ||
    engine.installation !== null ||
    engine.managedRuntime !== undefined
  );
}

function installUrl(driverKind: string): string | null {
  const entry = harnessCatalogEntry(driverKind);
  if (!entry) return null;
  if (entry.runtime.shape === "installed") return entry.runtime.installUrl;
  return entry.installed?.installUrl ?? null;
}

const runInTerminal = "Run this in Terminal";

/**
 * What one engine's status line says and offers. `pending` is a step this
 * screen sent that the snapshot has not caught up with.
 */
export function engineStatus({
  engine,
  environment,
  pending = null,
}: {
  readonly engine: EngineGroup;
  readonly environment: Pick<EnvironmentSummary, "connected" | "harnessAuthenticationAllowed">;
  readonly pending?: "install" | "update" | null;
}): EngineStatus {
  const name = engine.engineName;
  const installation = engine.installation;
  const managed = engine.managedRuntime;
  if (installation) {
    const { latestVersion, update, version } = installation;
    const allowed = engineUpdatesAllowed(environment);
    const current = shortEngineVersion(version);
    const newer =
      latestVersion !== null && compareEngineRevisions(latestVersion, version) > 0
        ? shortEngineVersion(latestVersion)
        : null;
    const base = {
      action: null,
      detail: null,
      fullVersion: current === version ? null : version,
      manual: null,
      modelHint: installation.modelUpdateHint ?? null,
      version: { current, next: null },
      working: false,
    } as const;
    const offered = { ...base, version: { current, next: newer } };
    const command = installation.manualCommand ?? null;
    if (pending === "update" || update === "updating") {
      return {
        ...base,
        label: newer ? `Updating to ${newer}…` : "Updating…",
        tone: "accent",
        working: true,
      };
    }
    switch (update) {
      case "available":
        return {
          ...offered,
          action: allowed
            ? {
                accessibleLabel: newer ? `Update ${name} to ${newer}` : `Update ${name}`,
                kind: "update",
                label: "Update",
                prominent: true,
              }
            : null,
          detail: installation.detail ?? null,
          label: "Update available",
          tone: "accent",
        };
      case "current":
        return { ...base, detail: installation.detail ?? null, label: "Up to date", tone: "ok" };
      case "succeeded":
        return { ...base, label: "Updated", tone: "ok" };
      case "unknown":
        // No release to compare with: the engine's own updater is the only check.
        return {
          ...base,
          action: allowed
            ? {
                accessibleLabel: `Check for ${name} updates`,
                kind: "update",
                label: "Check for updates",
                prominent: false,
              }
            : null,
          detail: installation.detail ?? null,
          label: null,
          tone: "quiet",
        };
      case "failed":
        return {
          ...base,
          action: allowed
            ? {
                accessibleLabel: `Try updating ${name} again`,
                kind: "update",
                label: "Try again",
                prominent: true,
              }
            : null,
          detail: installation.detail ?? "The update didn’t finish.",
          label: "Update failed",
          manual: command
            ? { command, label: "How to update", lead: runInTerminal, open: true, url: null }
            : null,
          tone: "bad",
        };
      case "manual": {
        // Another tool installed it. How to update it is guidance only while
        // it might be behind, and clutter once it is known to be current.
        const known = latestVersion !== null && newer === null;
        const lead = installation.detail ?? (command ? runInTerminal : null);
        return {
          ...offered,
          label: newer ? "Update available" : known ? "Up to date" : "Updated outside Opensteer",
          manual:
            !known && lead
              ? { command, label: "How to update", lead, open: false, url: null }
              : null,
          tone: newer ? "accent" : known ? "ok" : "quiet",
        };
      }
    }
  }
  if (managed) {
    const current = shortEngineVersion(managed.version);
    return {
      action: null,
      detail: null,
      fullVersion: current === managed.version ? null : managed.version,
      label: managed.label,
      manual: null,
      modelHint: null,
      tone: "ok",
      version: { current, next: null },
      working: false,
    };
  }
  const allowed = environment.connected && environment.harnessAuthenticationAllowed;
  const install = engine.install;
  const base = {
    action: null,
    detail: null,
    fullVersion: null,
    manual: null,
    modelHint: null,
    version: null,
    working: false,
  } as const;
  if (engine.unavailableReason === null) return { ...base, label: null, tone: "quiet" };
  const url = installUrl(engine.driverKind);
  const byHand = (command: string | null, open = false): EngineManualStep | null =>
    command || url
      ? {
          command,
          label: "How to install",
          lead: command ? runInTerminal : `Install ${name} from its website.`,
          open,
          url: command ? null : url,
        }
      : null;
  if (pending === "install" || install?.status === "installing") {
    return { ...base, label: "Installing…", tone: "accent", working: true };
  }
  switch (install?.status) {
    case "succeeded":
      return { ...base, label: "Installed", tone: "ok" };
    case "failed":
      return {
        ...base,
        action: allowed
          ? {
              accessibleLabel: `Try installing ${name} again`,
              kind: "install",
              label: "Try again",
              prominent: true,
            }
          : null,
        detail: install.detail ?? "The install didn’t finish.",
        label: "Install failed",
        manual: byHand(install.manualCommand ?? null, true),
        tone: "bad",
      };
    case "available":
      if (allowed)
        return {
          ...base,
          action: {
            accessibleLabel: `Install ${name}`,
            kind: "install",
            label: "Install",
            prominent: false,
          },
          detail: "Opensteer can install it on this computer.",
          label: "Not installed",
          tone: "quiet",
        };
      break;
  }
  const manual = byHand(install?.manualCommand ?? null);
  return {
    ...base,
    // The Runner's own sentence says how only when there is no step to show.
    detail: manual
      ? "Install it yourself. Opensteer finds it within a minute."
      : (install?.detail ?? engine.unavailableReason),
    label: "Not installed",
    manual,
    tone: "quiet",
  };
}

export const automaticUpdatesTitle = "Update engines automatically";

/** The computer's one automatic-updates switch, and the engines it covers. */
export interface AutomaticUpdatesView {
  /** The computer is online and this person manages its engines. */
  readonly changeable: boolean;
  /** Names the engines it covers and what it does. */
  readonly description: string;
  readonly enabled: boolean;
  readonly title: string;
}

function eitherOf(names: readonly string[]): string {
  return names.length <= 2
    ? names.join(" or ")
    : `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`;
}

/**
 * The switch exists only where the computer keeps the one preference and some
 * engine on it can update by itself; one Opensteer can't update is never
 * implied to be covered. `pending` is the value this screen sent until the
 * snapshot catches up.
 */
export function automaticUpdatesView({
  engines,
  environment,
  pending = null,
}: {
  readonly engines: readonly EngineGroup[];
  readonly environment: Pick<
    EnvironmentSummary,
    "can" | "connected" | "harnessAuthenticationAllowed"
  >;
  readonly pending?: boolean | null;
}): AutomaticUpdatesView | null {
  if (!environment.can.automaticEngineUpdates) return null;
  const covered = engines.filter((engine) => engine.installation?.automaticUpdates !== undefined);
  if (covered.length === 0) return null;
  return {
    changeable: environment.connected && environment.harnessAuthenticationAllowed,
    description: `When a new version of ${eitherOf(covered.map((engine) => engine.engineName))} comes out, Opensteer waits a day, then updates it while no agent is working.`,
    enabled: pending ?? covered.some((engine) => engine.installation?.automaticUpdates === true),
    title: automaticUpdatesTitle,
  };
}

/** The command that updates an engine on its work location now. */
export function engineUpdateRequest(input: {
  readonly driverKind: string;
  readonly environmentId: string;
}): Extract<HostApiCommandInput, { type: "harness.update" }> {
  return {
    driverKind: input.driverKind,
    environmentId: input.environmentId,
    idempotencyKey: mutationIdempotencyKey(
      `harness-update:${input.environmentId}:${input.driverKind}`,
    ),
    type: "harness.update",
  };
}

/** The command that turns a work location's automatic engine updates on or off. */
export function automaticUpdatesRequest(input: {
  readonly enabled: boolean;
  readonly environmentId: string;
}): Extract<HostApiCommandInput, { type: "harness.automaticUpdates.set" }> {
  return {
    enabled: input.enabled,
    environmentId: input.environmentId,
    idempotencyKey: mutationIdempotencyKey(
      `harness-automatic-updates:${input.environmentId}:${input.enabled}`,
    ),
    type: "harness.automaticUpdates.set",
  };
}

/** The command that installs an engine on its work location. */
export function engineInstallRequest(input: {
  readonly driverKind: string;
  readonly environmentId: string;
}): Extract<HostApiCommandInput, { type: "harness.install" }> {
  return {
    driverKind: input.driverKind,
    environmentId: input.environmentId,
    idempotencyKey: mutationIdempotencyKey(
      `harness-install:${input.environmentId}:${input.driverKind}`,
    ),
    type: "harness.install",
  };
}

/**
 * The name a new account of a model server starts with: what the server is
 * when it runs on the account's own computer, otherwise its address.
 */
export function endpointAccountName(
  source: HarnessSourceDescriptor,
  fields: Readonly<Record<string, string>>,
): string | null {
  const runtime = source.fields.find((field) => field.kind === "select");
  for (const field of source.fields) {
    const value = fields[field.id];
    if (field.kind !== "url" || value === undefined) continue;
    const name = serverAccountName(runtime ? fields[runtime.id] : undefined, value);
    if (name) return name;
  }
  return null;
}

/**
 * The source pressing Add account starts with, with nothing to ask first: the
 * only one, or the service's own. Any other source stays one step away.
 */
export function directSource(
  sources: readonly HarnessSourceDescriptor[],
): HarnessSourceDescriptor | undefined {
  const candidates =
    sources.length === 1 ? sources : sources.filter((source) => source.kind === "first-party");
  return candidates.length === 1 && candidates[0]!.fields.length === 0 ? candidates[0] : undefined;
}

/** The source an account was added for, as its engine declares it here. */
export function accountSource(
  environment: EnvironmentSummary,
  profile: HarnessSummary,
): HarnessSourceDescriptor | null {
  const advertised = environment.harnessDrivers.find(
    (driver) => driver.driverKind === profile.driverKind,
  );
  if (!advertised || advertised.readiness === "unavailable") return null;
  return advertised.sources.find((source) => source.sourceId === profile.sourceId) ?? null;
}

/**
 * Who this account signs in as, how it is paid for, and what is left of it.
 *
 * Nothing is second-guessed here: a driver emits `billingLabel` only when it
 * adds something the auth kind does not already say, so suppressing it would
 * throw away the one word — a plan name, a lab — the driver thought worth the
 * room. Usage is shown only for a source that can actually report windows,
 * because an empty bar reads as plenty left.
 */
export function aiEngineAccountLine(
  connection: HarnessObservedConnection | null,
  source: HarnessSourceDescriptor | null,
  now: number = Date.now(),
  labelInTitle = false,
): string | null {
  if (!connection) return null;
  const line = [
    labelInTitle ? undefined : connection.accountLabel,
    connection.billingLabel,
    source?.quota === "windows" ? describeConnectionUsage(connection, now) : undefined,
  ]
    .filter((part): part is string => Boolean(part))
    .join(" · ");
  return line.length > 0 ? line : null;
}

export interface AiEngineStatus {
  readonly detail: string;
  readonly label: string;
  /** `quiet`: nothing is wrong with it, and it doesn't run now. */
  readonly tone: "bad" | "ok" | "quiet" | "warn";
}

function aiEngineStatus(
  environment: EnvironmentSummary | null,
  profile: HarnessSummary,
  catalog: HarnessCatalog | undefined,
  unavailableReason: string | null = null,
  modelSettings = false,
): AiEngineStatus {
  // The Home rules it out: its own reason, and no trouble with the account.
  const { refused } = profile;
  if (refused !== undefined) return { detail: refused, label: refused, tone: "quiet" };
  if (includedUnavailable(profile))
    return {
      detail:
        "Included AI is unavailable. Sign in with your plan or add an API key in Settings → AI.",
      label: "Unavailable",
      tone: "quiet",
    };
  if (!environment?.connected) {
    return { detail: "This work location is offline", label: "Offline", tone: "bad" };
  }
  // The Runner cannot run this engine here at all, so it reports no catalog for
  // the account and the only thing worth saying is its own sentence.
  if (unavailableReason !== null) {
    return { detail: unavailableReason, label: "Needs attention", tone: "bad" };
  }
  if (needsSignIn(profile, catalog)) {
    return {
      detail:
        catalog?.status === "authentication-required"
          ? catalog.detail
          : "Sign in again on that computer, then run a task with this account.",
      label: "Sign in required",
      tone: "warn",
    };
  }
  // The server answered, but a ready catalog with nothing runnable is not ready.
  if (catalog?.status === "ready" && !catalog.models.some((model) => !model.unavailableReason)) {
    const updateRequiredCount = catalog.updateRequiredModels?.length ?? 0;
    const allModelsUnavailable =
      catalog.models.length > 0 &&
      catalog.models.every((model) => Boolean(model.unavailableReason));
    // The Home rules it out: its own reason, and no trouble with the account.
    if (allModelsUnavailable && catalog.models.every((model) => model.withheld)) {
      const reason = catalog.models[0]!.unavailableReason!;
      return { detail: reason, label: reason, tone: "quiet" };
    }
    return modelSettings
      ? {
          detail: catalog.models.some((model) => model.needsContextWindow)
            ? "Tell Opensteer each model’s context size to start using it."
            : allModelsUnavailable
              ? catalog.models[0]!.unavailableReason!
              : "None of its models can run",
          label: "Needs setup",
          tone: "warn",
        }
      : {
          detail:
            updateRequiredCount > 0
              ? "Update this engine to use its newer models."
              : allModelsUnavailable
                ? catalog.models[0]!.unavailableReason!
                : (catalog.detail ?? "None of its models can run"),
          label: updateRequiredCount > 0 ? "Update available" : "Needs attention",
          tone: updateRequiredCount > 0 ? "warn" : "bad",
        };
  }
  if (catalog?.status === "ready") {
    return { detail: catalog.detail ?? "Ready to run", label: "Ready", tone: "ok" };
  }
  if (catalog?.status === "preparing") {
    return { detail: catalog.detail, label: "Preparing", tone: "warn" };
  }
  return {
    detail: catalog?.detail ?? "Checking this AI engine",
    label:
      catalog?.status === "unavailable" || catalog?.status === "error"
        ? "Needs attention"
        : "Starting",
    tone: catalog?.status === "unavailable" || catalog?.status === "error" ? "bad" : "warn",
  };
}

export interface AiEngineAccountRow {
  /** Whose account it was before a move, until somebody is signed in. In `line` too. */
  readonly before: string | null;
  readonly connection: HarnessObservedConnection | null;
  readonly line: string | null;
  readonly name: string;
  readonly server: boolean;
  readonly status: AiEngineStatus | null;
}

/**
 * What one account's row says: who it is and how much plan is left. A status
 * appears only when something needs attention.
 */
export function aiEngineAccountRow({
  catalog,
  engineName,
  environment,
  now = Date.now(),
  profile,
  source,
  unavailableReason,
}: {
  readonly catalog: HarnessCatalog | undefined;
  readonly engineName: string;
  readonly environment: EnvironmentSummary;
  readonly now?: number;
  readonly profile: HarnessSummary;
  readonly source: HarnessSourceDescriptor | null;
  readonly unavailableReason: string | null;
}): AiEngineAccountRow {
  const status: AiEngineStatus =
    profile.enabled || profile.refused !== undefined
      ? aiEngineStatus(
          environment,
          profile,
          catalog,
          unavailableReason,
          source?.modelSettings === true,
        )
      : {
          detail: "Turned off. Threads that use it keep it selected but cannot run.",
          label: "Off",
          tone: "warn",
        };
  const connection = catalog ? observedAccountConnection(catalog.connections) : null;
  const name = accountDisplayName({
    accountLabel: connection?.accountLabel,
    engineName,
    name: profile.name,
  });
  // A model server is known by its address, whether it takes a key, and the
  // engine that talks to it — it is listed with the server, not the engine.
  const server = isModelServerSource(source);
  const accountLine = server
    ? [
        // A server named for its address need not say the address twice.
        connection?.label !== undefined && connection.label !== profile.name
          ? connection.label
          : null,
        connection?.authKind === "api-key" ? "API key" : null,
        `Runs with ${engineName}`,
      ]
        .filter((part): part is string => part !== null)
        .join(" · ")
    : aiEngineAccountLine(connection, source, now, name === connection?.accountLabel);
  const ready = status.tone === "ok";
  // The Sign in button says all there is to say about an account that has one.
  const signInOffered =
    needsSignIn(profile, catalog) && catalog !== undefined && catalog.setupMethods.length > 0;
  const before = connection ? null : addressBefore(profile);
  const line = [ready ? accountLine : signInOffered ? null : status.detail, before];
  return {
    before,
    connection,
    line: line.filter(Boolean).join(" · ") || null,
    name,
    server,
    status: ready ? null : status,
  };
}

/** What the person chose: a source, and a value for each field it declares. */
export interface AddAccountChoice {
  readonly fields: Readonly<Record<string, string>>;
  readonly source: HarnessSourceDescriptor;
}

/** The address field of a source that talks to an endpoint the person names. */
export function addAccountAddressField(
  source: HarnessSourceDescriptor | undefined,
): HarnessSourceField | undefined {
  return source?.fields.find((field) => field.kind === "url");
}

/** A source's own defaults, so a field with a sensible answer starts with it. */
export function addAccountInitialValues(
  source: HarnessSourceDescriptor | undefined,
): Record<string, string> {
  return Object.fromEntries(
    (source?.fields ?? []).flatMap((field) =>
      field.defaultValue !== undefined ? [[field.id, field.defaultValue]] : [],
    ),
  );
}

export function accountFieldProblem(
  source: HarnessSourceDescriptor,
  field: HarnessSourceField,
  value: string,
): string | null {
  if (!value) return null;
  if (field.kind === "url") {
    return parseHttpEndpointBaseUrl(normalizeAccountUrl(source, value))
      ? null
      : serverAddressProblem(value);
  }
  if (source.sourceId !== "acp-registry" && source.sourceId !== "acp-local") return null;
  if (field.id === "agent" && !acpAgentId.safeParse(value).success)
    return "Use a lowercase agent ID of up to 100 characters, such as github-copilot-cli.";
  if (field.id === "keyVariable" && !acpKeyVariable.safeParse(value).success)
    return "Use a variable name such as GEMINI_API_KEY. Enter the secret only at sign-in.";
  if (field.id === "models" && !acpModelList.safeParse(value).success)
    return "Use up to 255 characters per model ID and 2,048 total.";
  return null;
}

/** Whether a value can be sent for this field; an optional one may be blank. */
function fieldAccepts(
  source: HarnessSourceDescriptor,
  field: HarnessSourceField,
  value: string,
): boolean {
  if (value === "") return field.required === false;
  if (field.kind === "select") {
    return field.options?.some((option) => option.value === value) ?? false;
  }
  return accountFieldProblem(source, field, value) === null;
}

export function addAccountComplete(
  source: HarnessSourceDescriptor,
  values: Readonly<Record<string, string>>,
): boolean {
  return source.fields.every((field) =>
    fieldAccepts(source, field, (values[field.id] ?? "").trim()),
  );
}

export function addAccountChoice(
  source: HarnessSourceDescriptor,
  values: Readonly<Record<string, string>>,
): AddAccountChoice {
  return {
    fields: Object.fromEntries(
      source.fields.flatMap((field) => {
        const value = (values[field.id] ?? "").trim();
        if (!value) return [];
        const normalized = field.kind === "url" ? normalizeAccountUrl(source, value) : value;
        return [[field.id, normalized]];
      }),
    ),
    source,
  };
}

/**
 * The command that creates an account. Names are taken from the accounts as
 * they are now, not as they were when the person started, so two accounts added
 * in a row never collide.
 */
export function accountCreateRequest(input: {
  readonly accentColor?: HarnessAccentColor | null;
  readonly choice: AddAccountChoice;
  readonly driverKind: string;
  readonly engineName: string;
  readonly environmentId: string;
  readonly harnesses: readonly HarnessSummary[];
}): Extract<HostApiCommandInput, { type: "harness.create" }> {
  const takenNames = input.harnesses
    .filter(
      (harness) =>
        harness.environmentId === input.environmentId && harness.driverKind === input.driverKind,
    )
    .map((harness) => harness.name);
  // An account of the lab itself is named after the engine; one that talks
  // somewhere else is named after that place — the endpoint's host when the
  // person typed one — so "openrouter.ai" never reads as "Codex 2".
  const selectedAgent = input.driverKind === "acp" ? input.choice.fields.agent : undefined;
  const baseName = selectedAgent
    ? (acpAgents.find((entry) => entry.id === selectedAgent)?.name ?? selectedAgent)
    : input.choice.source.kind === "first-party"
      ? input.engineName
      : (endpointAccountName(input.choice.source, input.choice.fields) ??
        input.choice.source.label);
  return {
    ...(input.accentColor ? { accentColor: input.accentColor } : {}),
    ...(Object.keys(input.choice.fields).length > 0 ? { config: input.choice.fields } : {}),
    driverKind: input.driverKind,
    environmentId: input.environmentId,
    idempotencyKey: mutationIdempotencyKey(
      `harness-create:${input.environmentId}:${input.driverKind}`,
    ),
    name: nextAccountName(baseName, takenNames),
    sourceId: input.choice.source.sourceId,
    stateKind: "isolated",
    type: "harness.create",
  };
}

/**
 * Input payload for `hostClient.rpc["harness.catalog.refresh"](...)`: omit
 * `harnessInstanceId` to revalidate an entire computer (respecting Host's 15s
 * freshness floor unless `force: true`), or specify one account.
 */
export function accountRefreshRequest(input: {
  readonly environmentId: string;
  readonly harnessInstanceId?: string;
  readonly force?: boolean;
}): {
  readonly environmentId: string;
  readonly harnessInstanceId?: string;
  readonly force?: boolean;
} {
  return {
    environmentId: input.environmentId,
    ...(input.harnessInstanceId ? { harnessInstanceId: input.harnessInstanceId } : {}),
    ...(input.force ? { force: true } : {}),
  };
}

/** Updates an account's display name and/or accent color. */
export function accountAppearanceRequest(input: {
  readonly accentColor?: HarnessAccentColor | null;
  readonly environmentId: string;
  readonly harnessInstanceId: string;
  readonly name: string;
}): Extract<HostApiCommandInput, { type: "harness.rename" }> {
  return {
    ...(input.accentColor !== undefined ? { accentColor: input.accentColor } : {}),
    environmentId: input.environmentId,
    harnessInstanceId: input.harnessInstanceId,
    idempotencyKey: mutationIdempotencyKey(`harness-rename:${input.harnessInstanceId}`),
    name: input.name,
    type: "harness.rename",
  };
}

export interface SourceCategoryGroup {
  readonly kind: HarnessSourceDescriptor["kind"];
  readonly label: string;
  readonly sources: readonly HarnessSourceDescriptor[];
}

const sourceCategoryOrder: readonly {
  readonly kind: HarnessSourceDescriptor["kind"];
  readonly label: string;
}[] = [
  { kind: "first-party", label: "Direct" },
  { kind: "cloud-identity", label: "Enterprise Cloud" },
  { kind: "gateway", label: "Gateways" },
  { kind: "compatible-endpoint", label: "Custom Endpoints" },
];

/**
 * Groups an engine's addable sources cleanly by category so direct accounts,
 * enterprise cloud platforms (Bedrock, Vertex, Foundry), gateways, and custom
 * endpoints are scannable at a glance.
 */
export function groupSourcesByCategory(
  sources: readonly HarnessSourceDescriptor[],
): SourceCategoryGroup[] {
  const result: SourceCategoryGroup[] = [];
  for (const category of sourceCategoryOrder) {
    const matching = sources.filter((source) => source.kind === category.kind);
    if (matching.length > 0) {
      result.push({
        kind: category.kind,
        label: category.label,
        sources: matching,
      });
    }
  }
  return result;
}

/**
 * Normalizes a URL entered in Add Account:
 * - Local model servers (`modelSettings: true`) and OpenAI-compatible sources
 *   fill in a missing scheme and default a bare origin to `/v1`.
 * - Cloud & custom endpoints (Bedrock, Azure AI Foundry, Anthropic-compatible
 *   gateways, etc.) fill in a missing scheme (`http://` for loopback, `https://`
 *   otherwise) and trim trailing slashes without appending `/v1`.
 */
export function normalizeAccountUrl(
  source: HarnessSourceDescriptor | null | undefined,
  value: string,
): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (isModelServerSource(source) || source?.sourceId === "openai-compatible") {
    return normalizeServerAddress(trimmed);
  }
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed);
  if (hasScheme) {
    return trimmed.replace(/\/+$/u, "");
  }
  const probe = parseHttpEndpointBaseUrl(`http://${trimmed}`);
  if (!probe) return trimmed.replace(/\/+$/u, "");
  const scheme = isLoopbackHostname(probe.hostname) ? "http" : "https";
  return `${scheme}://${trimmed}`.replace(/\/+$/u, "");
}

/** Formats how recently an account's catalog was verified ("Just now", "2m ago", "1h ago"). */
export function formatCatalogCheckedAge(
  capturedAt: string | null | undefined,
  now: number = Date.now(),
): string | null {
  if (!capturedAt) return null;
  const parsed = Date.parse(capturedAt);
  if (!Number.isFinite(parsed)) return null;
  const deltaSec = Math.max(0, Math.floor((now - parsed) / 1000));
  if (deltaSec < 60) return "Just now";
  const mins = Math.floor(deltaSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

/**
 * Honest single-line freshness copy for picker and settings footers.
 * Retained fallback catalogs anchor to `lastReadyAt` so a failed check never
 * reads as freshly verified.
 */
export function formatCatalogFreshnessLabel(
  freshness:
    | {
        readonly capturedAt?: string | null;
        readonly lastReadyAt?: string | null;
        readonly retained?: boolean;
      }
    | null
    | undefined,
  now: number = Date.now(),
): string | null {
  if (!freshness) return null;
  if (freshness.retained) {
    const readyAge = formatCatalogCheckedAge(freshness.lastReadyAt ?? freshness.capturedAt, now);
    if (!readyAge) return "Saved models";
    return readyAge === "Just now"
      ? "Saved models · from just now"
      : `Saved models · from ${readyAge}`;
  }
  const checkedAge = formatCatalogCheckedAge(freshness.capturedAt, now);
  if (!checkedAge) return null;
  return checkedAge === "Just now" ? "Checked just now" : `Checked ${checkedAge}`;
}
