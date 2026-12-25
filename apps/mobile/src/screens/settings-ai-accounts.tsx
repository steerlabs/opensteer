import { deviceWords } from "@opensteer/client/computers";
import {
  companyRefuses,
  isDefaultAccount,
  fromCompany,
  accountAppearanceRequest,
  accountRefreshRequest,
  accountSource,
  aiComputers,
  aiEngineAccountRow,
  aiEngineActions,
  automaticUpdatesRequest,
  automaticUpdatesView,
  currentConnectionUsage,
  engineGroups,
  engineInstallRequest,
  engineInstalled,
  engineStatus,
  engineUpdateRequest,
  formatCatalogCheckedAge,
  mutationIdempotencyKey,
  offersMcpServers,
  splitLegacyModels,
  unwrapRpcResult,
  type AiEngineAction,
  type EngineStatus,
  type HarnessSummary,
  type HostClient,
  type HostSnapshot,
} from "@opensteer/client/host";
import {
  useCloudAiAway,
  useCompany,
  useExtraModels,
  useHostSelector,
  useUnreadableResources,
} from "@opensteer/client/react";
import { clientIssue, presentClientIssue } from "@opensteer/client/feedback";
import {
  isModelFavorite,
  isModelHidden,
  rememberExecutionChoice,
  type ExecutionChoice,
  type ExecutionPreferences,
  type HarnessAccentColor,
  type ModelPreferenceEntry,
  type TabId,
} from "@opensteer/core";
import type { HarnessModelDescriptor, HarnessObservedConnection } from "@opensteer/protocol";
import * as Clipboard from "expo-clipboard";
import { useState, type ReactNode } from "react";
import { Alert, Linking, StyleSheet, View } from "react-native";
import { space } from "../theme.js";
import { accentColorValue } from "../thread/settings/provider-brand.js";
import { notDone, settingsFooter, useScreenAction } from "../ui/client-feedback.js";
import { AppText, Field, PrimaryButton } from "../ui/primitives.js";
import { Sheet } from "../ui/sheet.js";
import { AccentField } from "./add-account-form.js";
import { McpServersSheet } from "./mcp-servers-sheet.js";
import type {
  AiAccountRow,
  AiAccountsForm,
  AiEngineAccounts,
  AiEngineStatus,
} from "./settings-form.types.js";
import { useAccountSignIn } from "./use-account-sign-in.js";

/** Everything an account's row offers, with the words the web has for each. */
export interface AccountAction {
  readonly id: Exclude<AiEngineAction["id"], "models"> | "extra-models" | "mcp-servers";
  readonly label: string;
}

/** One of a plan's limits, as what is left of it. */
export interface AccountUsage {
  readonly label: string;
  /** Zero to one. */
  readonly left: number;
  /** "36% left · resets Tue 9:00 AM". */
  readonly detail: string;
  readonly low: boolean;
}

/** A model an account can run: whether it is a favorite, and whether the picker lists it. */
export interface AccountModel {
  readonly key: string;
  readonly name: string;
  /** Why it can't run, or which provider behind the engine it comes from. */
  readonly detail: string | null;
  readonly favorite: boolean;
  readonly shown: boolean;
  onFavorite(favorite: boolean): void;
  onShow(shown: boolean): void;
}

/** An account's models, folded under their count until they are asked for. */
export interface AccountModels {
  readonly label: string;
  readonly expanded: boolean;
  /** Empty while folded. */
  readonly rows: readonly AccountModel[];
  /** The way to the rest of a long list. */
  readonly more: { readonly label: string; onPress(): void } | null;
  onToggle(): void;
}

export interface AccountRow extends Omit<AiAccountRow, "menu" | "primary"> {
  /** The colour the person gave this account, to tell it from another at a glance. */
  readonly accent?: string | null;
  readonly menu: readonly AccountAction[];
  readonly models?: AccountModels | null;
  readonly primary: AccountAction | null;
  readonly usage?: readonly AccountUsage[];
}

/** The computer whose accounts are shown, and looking at all of them again. */
export interface AccountsComputer {
  readonly name: string;
  /** "Awake · Checked 2m ago". */
  readonly status: string;
  readonly refreshable: boolean;
  readonly refreshing: boolean;
  onRefreshAll(): void;
}

export interface AiSettingsAccounts extends Omit<AiAccountsForm, "groups" | "onAction"> {
  readonly computer?: AccountsComputer | null;
  readonly groups: readonly (Omit<AiEngineAccounts, "rows"> & {
    readonly rows: readonly AccountRow[];
  })[];
  onAction(harnessInstanceId: string, action: AccountAction): void;
  /** Opens the way to connect another computer. */
  onAddComputer?(): void;
  /** Why the Home would add none, said in its place. */
  readonly addComputerRefused?: string | null;
}

interface AccountInput {
  readonly environmentId: string;
  readonly harnessInstanceId: string;
}

/** One account, or every account on a computer, looked at again. */
interface RefreshInput {
  readonly environmentId: string;
  readonly force?: boolean;
  readonly harnessInstanceId?: string;
}

interface AppearanceInput extends AccountInput {
  /** Sent only when it was changed: a Home from before colours takes a name alone. */
  readonly accentColor?: HarnessAccentColor | null;
  readonly name: string;
}

/** `busyId` while every account on the computer is being looked at. */
const everyAccount = "every-account";

interface EngineInput {
  readonly driverKind: string;
  readonly environmentId: string;
}

type Accounts = Pick<
  HostSnapshot,
  "environments" | "executionPreferences" | "harnesses" | "machines"
> & {
  readonly harnessUpdateAvailable: boolean;
};

const selectAccounts = ({
  environments,
  executionPreferences,
  harnesses,
  harnessUpdateAvailable,
  machines,
}: HostSnapshot): Accounts => ({
  environments,
  executionPreferences,
  harnesses,
  harnessUpdateAvailable: harnessUpdateAvailable === true,
  machines,
});
const sameAccounts = (left: Accounts, right: Accounts) =>
  left.environments === right.environments &&
  left.executionPreferences === right.executionPreferences &&
  left.harnesses === right.harnesses &&
  left.machines === right.machines &&
  left.harnessUpdateAvailable === right.harnessUpdateAvailable;

type CopyResult = { readonly command: string; readonly copied: boolean };

/**
 * An engine's status as a phone shows it: its version over its state, the one
 * step that moves it on, then how to do it by hand with whether copying the
 * command worked. An engine that isn't installed is titled with its name.
 */
export function engineStatusForm({
  copyResult = null,
  name,
  status,
}: {
  readonly copyResult?: CopyResult | null;
  /** The engine's name, for one that isn't installed. */
  readonly name?: string;
  readonly status: EngineStatus;
}): AiEngineStatus {
  const lines = (...parts: readonly (string | null)[]) =>
    parts.filter((part): part is string => part !== null && part !== "").join("\n") || null;
  const { action, label, manual, version } = status;
  // "0.166.0 available" under "Version 0.163.0": the version in use stays the title.
  const state = version?.next ? `${version.next} available` : label;
  const copied =
    manual?.command && copyResult?.command === manual.command
      ? copyResult.copied
        ? "Command copied."
        : "Couldn’t copy. Try again."
      : null;
  return {
    action: action
      ? { accessibilityLabel: action.accessibleLabel, kind: action.kind, label: action.label }
      : null,
    busy: status.working,
    // The section says an engine here isn't installed; its state says only what changed.
    detail:
      name !== undefined
        ? lines(label === "Not installed" ? null : label, status.detail)
        : lines(version ? state : null, status.detail),
    manual: manual
      ? {
          command: manual.command,
          lead: copied ?? manual.lead,
          title: manual.label,
          url: manual.url,
        }
      : null,
    modelHint: status.modelHint,
    title: name ?? (version ? `Version ${version.current}` : (label ?? "")),
    tone: status.tone,
  };
}

/** Setting a model's context size is a form the web has; a phone leaves it out. */
function offered(action: AiEngineAction | null): readonly AccountAction[] {
  if (action === null || action.id === "models") return [];
  // The same sheet sets both.
  return [{ id: action.id, label: action.id === "rename" ? "Name and color" : action.label }];
}

/** What is left of a plan, limit by limit, as far as anyone has looked. */
export function accountUsage(
  connection: HarnessObservedConnection | null,
  now: number = Date.now(),
): readonly AccountUsage[] {
  const usage = connection === null ? null : currentConnectionUsage(connection, now);
  return (usage?.windows ?? []).map((window) => {
    const left = Math.min(100, Math.max(0, 100 - window.usedPercent));
    const resets = window.resetsAt === null ? null : resetTime(window.resetsAt, now);
    return {
      detail: [
        left === 0 ? "Limit reached" : `${String(Math.round(left))}% left`,
        resets === null ? null : `resets ${resets}`,
      ]
        .filter((part) => part !== null)
        .join(" · "),
      label: window.label,
      left: left / 100,
      low: left <= 10,
    };
  });
}

/** A time alone today, then a weekday, then a date once a weekday could mean two. */
function resetTime(resetsAt: string, now: number): string | null {
  const reset = new Date(resetsAt);
  if (Number.isNaN(reset.getTime())) return null;
  const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(
    reset,
  );
  if (reset.toDateString() === new Date(now).toDateString()) return time;
  const week = reset.getTime() - now < 6 * 24 * 60 * 60 * 1_000;
  const day = new Intl.DateTimeFormat(
    undefined,
    week ? { weekday: "short" } : { day: "numeric", month: "short" },
  ).format(reset);
  return `${day} ${time}`;
}

/** How many of an account's models are listed before the rest are asked for. */
const listedModels = 10;

type ModelChoice = Pick<ExecutionChoice, "favorite" | "hiddenModel">;

/**
 * Favorites and hidden models as the person just set them: each change stands over the Home's
 * record until the Home answers, so a switch never springs back on a slow link.
 */
function useModelPreferences(
  host: HostClient,
  recorded: ExecutionPreferences,
  onFailure: (message: string | null) => void,
) {
  const [pending, setPending] = useState<readonly ModelChoice[]>([]);
  // A Home from before favorites sends neither list.
  const saved = {
    ...recorded,
    favorites: recorded.favorites ?? [],
    hiddenModels: recorded.hiddenModels ?? [],
  };
  return {
    preferences: pending.reduce<ExecutionPreferences>(rememberExecutionChoice, saved),
    remember: (choice: ModelChoice): void => {
      onFailure(null);
      setPending((choices) => [...choices, choice]);
      void host
        .rememberExecution(choice)
        .catch((error: unknown) => {
          const issue = clientIssue(error, { operation: "action", label: "change this" });
          onFailure(issue === null ? null : presentClientIssue(issue).title);
        })
        .finally(() => setPending((choices) => choices.filter((held) => held !== choice)));
    },
  };
}

const accountKinds = ["environment", "harness", "harness-catalog"] as const;

export function useAiAccounts(
  host: HostClient,
  /** Shows a tab of the Home's browser, where a sign-in that returns there is finished. */
  showTab?: (tabId: TabId) => void,
): {
  readonly backgroundNote: string;
  readonly form: AiSettingsAccounts;
  readonly sheet: ReactNode;
} {
  const { environments, executionPreferences, harnesses, harnessUpdateAvailable, machines } =
    useHostSelector(host, selectAccounts, sameAccounts);
  const company = useCompany(host);
  const accountsRead = useUnreadableResources(host, accountKinds);
  const [requestedEnvironment, setRequestedEnvironment] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<string | null>(null);
  const [copyResult, setCopyResult] = useState<{ command: string; copied: boolean } | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const { preferences, remember } = useModelPreferences(host, executionPreferences, setFailure);
  const [openModels, setOpenModels] = useState<{
    readonly accountId: string;
    readonly all: boolean;
  } | null>(null);
  const [editing, setEditing] = useState<HarnessSummary | null>(null);
  const [addingModels, setAddingModels] = useState<HarnessSummary | null>(null);
  const [listingServers, setListingServers] = useState<{
    readonly account: HarnessSummary;
    readonly engineName: string;
  } | null>(null);
  const signIn = useAccountSignIn(
    host,
    (outcome) => {
      setConfirmation(outcome.kind === "done" ? outcome.message : null);
      setFailure(outcome.kind === "failed" ? outcome.message : null);
    },
    showTab ? { showTab } : {},
  );
  const hasHarness = (id: string) => host.getSnapshot().harnesses.find((row) => row.id === id);
  const refreshModels = useScreenAction(host, "harness-catalog-refresh", {
    label: "refresh the models",
    done: "refreshed",
    happened: "the models were refreshed",
    execute: async (input: RefreshInput) => {
      unwrapRpcResult(await host.rpc["harness.catalog.refresh"](accountRefreshRequest(input)));
      // The new models arrive with the next snapshot; a failed reload doesn't undo the refresh.
      void host.refresh().catch(() => undefined);
    },
    // Refreshing a catalog changes nothing else, so checking is asking again.
    reconcile: async (input) => {
      unwrapRpcResult(await host.rpc["harness.catalog.refresh"](accountRefreshRequest(input)));
      return { kind: "confirmed", value: undefined };
    },
  });
  const makeDefault = useScreenAction(host, "harness-default", {
    label: "change the default account",
    done: "changed",
    happened: "the default account changed",
    execute: async (input: AccountInput) => {
      await host.dispatch({
        ...input,
        idempotencyKey: mutationIdempotencyKey(`harness-default:${input.harnessInstanceId}`),
        type: "harness.default.set",
      });
    },
    reconcile: async (input) =>
      hasHarness(input.harnessInstanceId)?.isDefault === true
        ? { kind: "confirmed", value: undefined }
        : notDone("changed"),
  });
  const remove = useScreenAction(host, "harness-delete", {
    label: "remove the account",
    done: "removed",
    happened: "the account was removed",
    execute: async (input: AccountInput) => {
      await host.dispatch({
        ...input,
        idempotencyKey: mutationIdempotencyKey(`harness-delete:${input.harnessInstanceId}`),
        type: "harness.delete",
      });
    },
    reconcile: async (input) =>
      hasHarness(input.harnessInstanceId)
        ? notDone("removed")
        : { kind: "confirmed", value: undefined },
  });
  const appearance = useScreenAction(host, "harness-rename", {
    label: "change the account",
    done: "changed",
    happened: "the account was changed",
    execute: async (input: AppearanceInput) => {
      await host.dispatch(accountAppearanceRequest(input));
    },
    reconcile: async (input) => {
      const account = hasHarness(input.harnessInstanceId);
      return account?.name === input.name &&
        (input.accentColor === undefined || (account.accentColor ?? null) === input.accentColor)
        ? { kind: "confirmed", value: undefined }
        : notDone("changed");
    },
  });
  const turn = useScreenAction(host, "harness-enabled", {
    label: "change the account",
    done: "changed",
    happened: "the account was changed",
    execute: async (input: AccountInput & { readonly enabled: boolean }) => {
      await host.dispatch({
        ...input,
        idempotencyKey: mutationIdempotencyKey(`harness-enabled:${input.harnessInstanceId}`),
        type: "harness.enabled.set",
      });
    },
    reconcile: async (input) =>
      hasHarness(input.harnessInstanceId)?.enabled === input.enabled
        ? { kind: "confirmed", value: undefined }
        : notDone("changed"),
  });
  const signOut = useScreenAction(host, "harness-sign-out", {
    label: "sign out",
    done: "signed out",
    happened: "the account was signed out",
    execute: async (input: AccountInput & { readonly connectionSlot: string }) => {
      await host.dispatch({
        ...input,
        idempotencyKey: mutationIdempotencyKey(`harness-logout:${input.harnessInstanceId}`),
        type: "harness.authentication.logout",
      });
      void host.refresh().catch(() => undefined);
    },
    reconcile: async (input) => {
      const connection = host
        .getSnapshot()
        .environments.find((candidate) => candidate.id === input.environmentId)
        ?.harnessCatalogs.find((catalog) => catalog.harnessInstanceId === input.harnessInstanceId)
        ?.connections.find((candidate) => candidate.connectionSlot === input.connectionSlot);
      return connection?.status === "connected"
        ? notDone("signed out")
        : { kind: "confirmed", value: undefined };
    },
  });
  const engineDriver = (input: EngineInput) =>
    host
      .getSnapshot()
      .environments.find((candidate) => candidate.id === input.environmentId)
      ?.harnessDrivers.find((driver) => driver.driverKind === input.driverKind);
  const engineUpdate = useScreenAction(host, "harness-update", {
    label: "update the agent",
    done: "updated",
    happened: "the agent was updated",
    execute: async (input: EngineInput) => {
      const result = await host.dispatch(engineUpdateRequest(input));
      if (result.type !== "harness.update") throw new Error("AI engine update command mismatch.");
      void host.refresh().catch(() => undefined);
    },
    // The snapshot says whether the computer took the update: it is under way or done.
    reconcile: async (input) => {
      const driver = engineDriver(input);
      const installation = driver && "installation" in driver ? driver.installation : undefined;
      if (!installation) return null;
      return installation.update === "available"
        ? notDone("updated")
        : { kind: "confirmed", value: undefined };
    },
  });
  const engineInstall = useScreenAction(host, "harness-install", {
    label: "install the agent",
    done: "installed",
    happened: "the agent was installed",
    execute: async (input: EngineInput) => {
      const result = await host.dispatch(engineInstallRequest(input));
      if (result.type !== "harness.install") throw new Error("AI engine install command mismatch.");
      void host.refresh().catch(() => undefined);
    },
    reconcile: async (input) => {
      const driver = engineDriver(input);
      if (!driver) return null;
      return driver.readiness !== "unavailable" ||
        driver.install?.status === "installing" ||
        driver.install?.status === "succeeded"
        ? { kind: "confirmed", value: undefined }
        : notDone("installed");
    },
  });
  const automaticUpdates = useScreenAction(host, "harness-automatic-updates", {
    label: "change automatic updates",
    done: "changed",
    happened: "automatic updates changed",
    execute: async (input: { readonly enabled: boolean; readonly environmentId: string }) => {
      const result = await host.dispatch(automaticUpdatesRequest(input));
      if (result.type !== "harness.automaticUpdates.set")
        throw new Error("Automatic updates command mismatch.");
      void host.refresh().catch(() => undefined);
    },
    // Every engine the computer's preference covers reports it.
    reconcile: async (input) => {
      const covered = (
        host.getSnapshot().environments.find((candidate) => candidate.id === input.environmentId)
          ?.harnessDrivers ?? []
      ).flatMap((driver) =>
        driver.installation?.automaticUpdates === undefined
          ? []
          : [driver.installation.automaticUpdates],
      );
      if (covered.length === 0) return null;
      return covered.every((enabled) => enabled === input.enabled)
        ? { kind: "confirmed", value: undefined }
        : notDone("changed");
    },
  });
  // What this screen sent and the snapshot has not caught up with, on the computer it was for.
  const [enginePending, setEnginePending] = useState<
    (EngineInput & { readonly kind: "install" | "update" }) | null
  >(null);
  const [automaticPending, setAutomaticPending] = useState<{
    readonly enabled: boolean;
    readonly environmentId: string;
  } | null>(null);
  const actions = [
    refreshModels,
    makeDefault,
    remove,
    appearance,
    turn,
    signOut,
    engineUpdate,
    engineInstall,
    automaticUpdates,
  ];
  const actionLine = actions.find((action) => action.line !== null)?.line ?? null;
  const line = failure
    ? { text: failure, tone: "danger" as const }
    : (settingsFooter(actionLine) ?? null);
  const computers = aiComputers({
    environments,
    // A phone runs no tasks, so it is at none of these.
    hereId: null,
    machines,
    requestedEnvironmentId: requestedEnvironment,
  });
  const environment = computers.selected?.environment ?? null;
  const cloudAway = useCloudAiAway(host, environment);
  const computerName = computers.selected?.name ?? "";
  // The company takes no accounts of the person's own: said once, where they are added.
  const addRefused = companyRefuses(company, "accounts");
  // An engine with no account waits for one, which the Home may refuse whichever it is.
  const engines = environment
    ? engineGroups(
        environment,
        harnesses.filter((harness) => harness.environmentId === environment.id),
        addRefused,
      ).filter(({ profiles }) => addRefused === null || profiles.length > 0)
    : [];
  const statusOf = (engine: (typeof engines)[number]) =>
    engineStatus({
      engine,
      environment: environment!,
      hostTakesUpdates: harnessUpdateAvailable,
      pending:
        enginePending?.environmentId === environment?.id &&
        enginePending?.driverKind === engine.driverKind
          ? enginePending.kind
          : null,
    });
  const groups = engines.filter(engineInstalled).map((engine) => ({
    engine,
    status: engineStatusForm({ copyResult, status: statusOf(engine) }),
    accounts: engine.profiles.map((profile) => {
      const catalog = environment!.harnessCatalogs.find(
        (candidate) => candidate.harnessInstanceId === profile.id,
      );
      const source = accountSource(environment!, profile);
      const connection = catalog
        ? (catalog.connections.find(({ status }) => status === "connected") ?? null)
        : null;
      const usage = profile.enabled ? accountUsage(connection) : [];
      return {
        catalog,
        given: fromCompany(company, profile),
        usage,
        actions: aiEngineActions({
          catalog,
          environment: environment!,
          profile,
          setupOpenable: true,
          source,
        }),
        profile,
        row: aiEngineAccountRow({
          // The bars say what is left; the line under the name need not say it again.
          catalog: usage.length > 0 ? withoutUsage(catalog!) : catalog,
          engineName: engine.engineName,
          environment: environment!,
          profile,
          source,
          unavailableReason: engine.unavailableReason,
        }),
        source,
      };
    }),
  }));
  const installable = engines
    .filter((engine) => !engineInstalled(engine))
    .map((engine) => ({
      driverKind: engine.driverKind,
      status: engineStatusForm({ copyResult, name: engine.engineName, status: statusOf(engine) }),
    }));
  const automatic = environment
    ? automaticUpdatesView({
        engines,
        environment,
        pending:
          automaticPending?.environmentId === environment.id ? automaticPending.enabled : null,
      })
    : null;

  const run = <Input,>(
    id: string,
    action: { readonly run: (input: Input) => Promise<unknown> },
    input: Input,
  ): void => {
    if (busyId !== null) return;
    setBusyId(id);
    setConfirmation(null);
    setFailure(null);
    dismissAll();
    void action.run(input).finally(() => setBusyId(null));
  };

  function dismissAll(): void {
    for (const action of actions) action.dismiss();
  }

  /** Runs one engine or computer action, with every other action waiting for it. */
  const runEngine = (id: string, operation: () => Promise<unknown>, settle: () => void): void => {
    if (busyId !== null) return;
    setBusyId(id);
    setCopyResult(null);
    setConfirmation(null);
    setFailure(null);
    dismissAll();
    void operation().finally(() => {
      setBusyId(null);
      settle();
    });
  };

  const accountModels = (
    profile: HarnessSummary,
    catalog: (typeof groups)[number]["accounts"][number]["catalog"],
  ): AccountModels | null => {
    if (!profile.enabled || catalog?.status !== "ready" || catalog.models.length === 0) return null;
    const entry = ({ modelId, providerId }: HarnessModelDescriptor): ModelPreferenceEntry => ({
      driverKind: profile.driverKind as ModelPreferenceEntry["driverKind"],
      modelId,
      providerId,
    });
    const { models } = catalog;
    const hidden = models.filter((model) => isModelHidden(preferences, entry(model))).length;
    const open = openModels?.accountId === profile.id ? openModels : null;
    // Superseded models come last, so a long list opens on what is current.
    const { active, legacy } = splitLegacyModels(models, (model) => model.isLegacy === true);
    const listed = open === null ? [] : [...active, ...legacy];
    return {
      expanded: open !== null,
      label: `Models · ${hidden > 0 ? `${String(hidden)} hidden` : `${String(models.length)} visible`}`,
      more:
        open === null || open.all || models.length <= listedModels
          ? null
          : {
              label: `Show all ${String(models.length)}`,
              onPress: () => setOpenModels({ accountId: profile.id, all: true }),
            },
      onToggle: () => setOpenModels(open === null ? { accountId: profile.id, all: false } : null),
      rows: (open?.all ? listed : listed.slice(0, listedModels)).map((model) => ({
        detail:
          model.unavailableReason ??
          catalog.subProviders?.find(({ id }) => id === model.subProviderId)?.label ??
          null,
        favorite: isModelFavorite(preferences, entry(model)),
        key: `${model.providerId}/${model.modelId}`,
        name: model.displayName,
        onFavorite: (pinned) => remember({ favorite: { entry: entry(model), pinned } }),
        onShow: (shown) => remember({ hiddenModel: { entry: entry(model), hidden: !shown } }),
        shown: !isModelHidden(preferences, entry(model)),
      })),
    };
  };

  const onAction: AiSettingsAccounts["onAction"] = (harnessInstanceId, action) => {
    if (!environment) return;
    const group = groups.find(({ accounts }) =>
      accounts.some(({ profile }) => profile.id === harnessInstanceId),
    );
    const account = group?.accounts.find(({ profile }) => profile.id === harnessInstanceId);
    if (!group || !account) return;
    const { engineName } = group.engine;
    const environmentId = environment.id;
    switch (action.id) {
      case "sign-in":
      case "add-connection": {
        setConfirmation(null);
        setFailure(null);
        const held = new Set(
          account.catalog?.connections.map(({ connectionSlot }) => connectionSlot) ?? [],
        );
        signIn.signIn({
          // A second connection goes in a slot nothing sits in, never over the first.
          ...(action.id === "add-connection"
            ? {
                selectMethod: (methods) =>
                  methods.find(
                    ({ connectionSlot }) =>
                      connectionSlot !== undefined && !held.has(connectionSlot),
                  )?.methodId,
              }
            : {}),
          environmentId,
          harnessInstanceId,
          title:
            account.source?.kind === "compatible-endpoint"
              ? `Connect ${account.profile.name}`
              : `Sign in to ${engineName}`,
          whereLabel: computerName,
        });
        return;
      }
      case "rename":
        setEditing(account.profile);
        return;
      case "extra-models":
        setAddingModels(account.profile);
        return;
      case "mcp-servers":
        setListingServers({ account: account.profile, engineName });
        return;
      case "toggle-enabled":
        run(harnessInstanceId, turn, {
          enabled: !account.profile.enabled,
          environmentId,
          harnessInstanceId,
        });
        return;
      case "sign-out": {
        const connected = (account.catalog?.connections ?? []).filter(
          ({ logoutSupported, status }) => status === "connected" && logoutSupported === true,
        );
        Alert.alert(
          `Sign out of ${account.row.name}?`,
          account.profile.stateKind === "ambient"
            ? `This also signs out the ${engineName} CLI on ${computerName}.`
            : `Tasks on ${computerName} can’t use this account until you sign in again.`,
          [
            { style: "cancel", text: "Cancel" },
            ...connected.map(({ connectionSlot, label }) => ({
              onPress: () =>
                run(harnessInstanceId, signOut, {
                  connectionSlot,
                  environmentId,
                  harnessInstanceId,
                }),
              style: "destructive" as const,
              text: connected.length > 1 ? `Sign out of ${label}` : "Sign out",
            })),
          ],
        );
        return;
      }
      case "refresh-models":
        run(harnessInstanceId, refreshModels, { environmentId, harnessInstanceId });
        return;
      case "make-default":
        run(harnessInstanceId, makeDefault, { environmentId, harnessInstanceId });
        return;
      case "remove":
        Alert.alert(
          `Remove ${account.row.name} from ${computerName}?`,
          `${
            account.profile.stateKind === "ambient"
              ? `The ${engineName} CLI on that computer keeps its sign-in — only Opensteer stops using it.`
              : "Its sign-in is deleted."
          } An account an active Thread is using cannot be removed.`,
          [
            { style: "cancel", text: "Cancel" },
            {
              onPress: () => run(harnessInstanceId, remove, { environmentId, harnessInstanceId }),
              style: "destructive",
              text: "Remove",
            },
          ],
        );
        return;
    }
  };

  return {
    backgroundNote: computers.backgroundNote,
    form: {
      addRefused,
      addComputerRefused: companyRefuses(company, "computers"),
      busyId,
      confirmation,
      // Accounts that could not be read are said so, with Try again, never shown empty or stale.
      line: accountsRead.unreadable
        ? {
            text: accountsRead.held
              ? "Couldn't refresh your AI accounts. Showing what was last loaded."
              : "Couldn't load your AI accounts.",
            tone: "danger",
            link: { label: "Try again", onPress: accountsRead.retry },
          }
        : (line ??
          (cloudAway && {
            text: cloudAway.text,
            ...(cloudAway.action
              ? { link: { label: cloudAway.action.label, onPress: cloudAway.action.run } }
              : {}),
          })),
      // Held accounts stay with their controls, so whatever is too large can be removed.
      groups: (accountsRead.unreadable && !accountsRead.held ? [] : groups).map(
        ({ accounts, engine, status }) => ({
          addable: engine.addable,
          driverKind: engine.driverKind,
          // An engine with no account says why once, unless Add account already does.
          empty:
            accounts.length > 0 || engine.addable
              ? null
              : (engine.unavailableReason ?? `No ${engine.engineName} account on this computer.`),
          name: engine.engineName,
          rows: accounts.map(({ actions, catalog, given, profile, row, usage }) => ({
            accent: accentColorValue(profile.accentColor),
            attention:
              row.status?.tone === "bad" ? "bad" : row.status?.tone === "warn" ? "warn" : null,
            id: profile.id,
            isDefault: isDefaultAccount(profile),
            line: [given, row.line].filter(Boolean).join(" · ") || null,
            menu: [
              ...actions.menu.flatMap(offered),
              ...(profile.refused === undefined &&
              host.getSnapshot().messageExecutionAvailable &&
              actions.menu.some(({ id }) => id === "rename")
                ? [{ id: "extra-models" as const, label: "Other model IDs" }]
                : []),
              ...(environment &&
              offersMcpServers(environment, profile) &&
              catalog?.status === "ready"
                ? [{ id: "mcp-servers" as const, label: "MCP servers" }]
                : []),
            ],
            models: accountModels(profile, catalog),
            name: row.name,
            primary: offered(actions.primary)[0] ?? null,
            usage,
          })),
          status,
        }),
      ),
      installable,
      automaticUpdates: automatic,
      computer:
        environment === null
          ? null
          : {
              name: computerName,
              onRefreshAll: () =>
                run(everyAccount, refreshModels, { environmentId: environment.id, force: true }),
              refreshable: environment.connected && busyId === null,
              refreshing: busyId === everyAccount,
              status: [
                deviceWords(
                  environment.connected ? "devices.status.awake" : "devices.status.asleepNow",
                ),
                checkedAge(environment),
              ]
                .filter((part) => part !== null)
                .join(" · "),
            },
      locationId: environment?.id ?? null,
      locations:
        computers.options.length > 1
          ? computers.options.map(({ id, label }) => ({ id, title: label }))
          : [],
      onAction,
      onAutomaticUpdates: (enabled) => {
        // Sent only where the computer keeps the preference and this person may change it.
        if (!environment || !automatic?.changeable) return;
        const input = { enabled, environmentId: environment.id };
        setAutomaticPending(input);
        runEngine(
          "automatic-updates",
          () => automaticUpdates.run(input),
          () => setAutomaticPending(null),
        );
      },
      onCopyCommand: (command) => {
        void Clipboard.setStringAsync(command)
          .catch(() => false)
          .then((copied) => setCopyResult({ command, copied }));
      },
      onEngineAction: (driverKind, kind) => {
        const engine = engines.find((candidate) => candidate.driverKind === driverKind);
        // Only the step the engine offers here, which says whether it's allowed.
        if (!environment || !engine || statusOf(engine).action?.kind !== kind) return;
        const input = { driverKind, environmentId: environment.id };
        setEnginePending({ ...input, kind });
        runEngine(
          `engine:${driverKind}`,
          () => (kind === "install" ? engineInstall.run(input) : engineUpdate.run(input)),
          () => setEnginePending(null),
        );
      },
      onOpenGuide: (url) => {
        void Linking.openURL(url).catch(() => undefined);
      },
      onAdd: (driverKind) => {
        const engine = groups.find((group) => group.engine.driverKind === driverKind)?.engine;
        if (!engine || !environment) return;
        setConfirmation(null);
        setFailure(null);
        signIn.addAccount(engine, { ...environment, name: computerName });
      },
      onChooseLocation: (id) => {
        setCopyResult(null);
        setRequestedEnvironment(id);
      },
    },
    sheet:
      // Signing in to a server takes the list's place, and the list is there again after it.
      listingServers !== null && signIn.sheet === null ? (
        <McpServersSheet
          account={listingServers.account}
          engineName={listingServers.engineName}
          environment={environment ?? undefined}
          host={host}
          key={listingServers.account.id}
          onClose={() => setListingServers(null)}
          onSignIn={(server, onDone) =>
            signIn.signIn({
              environmentId: listingServers.account.environmentId,
              harnessInstanceId: listingServers.account.id,
              mcpServer: server.name,
              onDone,
              title: `Sign in to ${server.title}`,
              whereLabel: computerName,
            })
          }
        />
      ) : addingModels !== null ? (
        <ExtraModelsSheet
          account={addingModels}
          host={host}
          key={addingModels.id}
          onClose={() => setAddingModels(null)}
        />
      ) : editing === null ? (
        signIn.sheet
      ) : (
        <AppearanceSheet
          account={editing}
          key={editing.id}
          onClose={() => setEditing(null)}
          onSave={(change) => {
            setEditing(null);
            run(editing.id, appearance, {
              ...change,
              environmentId: editing.environmentId,
              harnessInstanceId: editing.id,
            });
          }}
        />
      ),
  };
}

/** How long ago the computer's accounts were last looked at: the one waiting longest speaks. */
function checkedAge(environment: HostSnapshot["environments"][number]): string | null {
  const checked = environment.harnessCatalogs
    .flatMap(({ capturedAt }) => (capturedAt ? [capturedAt] : []))
    .sort()[0];
  const age = formatCatalogCheckedAge(checked);
  return age === null ? null : `Checked ${age.toLocaleLowerCase()}`;
}

function withoutUsage<Catalog extends { readonly connections: readonly object[] }>(
  catalog: Catalog,
): Catalog {
  return {
    ...catalog,
    connections: catalog.connections.map((connection) => ({ ...connection, usage: undefined })),
  };
}

/** What the person calls an account, and the colour that tells it from the others. */
function AppearanceSheet(props: {
  readonly account: HarnessSummary;
  readonly onClose: () => void;
  readonly onSave: (change: {
    readonly accentColor?: HarnessAccentColor | null;
    readonly name: string;
  }) => void;
}): ReactNode {
  const { account } = props;
  const before = account.accentColor ?? null;
  const [name, setName] = useState(account.name);
  const [accent, setAccent] = useState(before);
  const trimmed = name.trim();
  const save = (): void => {
    if (trimmed !== "")
      props.onSave({ name: trimmed, ...(accent === before ? {} : { accentColor: accent }) });
  };
  return (
    <Sheet
      footer={
        <PrimaryButton
          disabled={trimmed === "" || (trimmed === account.name && accent === before)}
          label="Save"
          onPress={save}
        />
      }
      onClose={props.onClose}
      open
      title="Name and color"
    >
      <View style={styles.appearance}>
        <Field
          input={{
            autoCorrect: false,
            maxLength: 120,
            onChangeText: setName,
            onSubmitEditing: save,
            returnKeyType: "done",
            value: name,
          }}
          label="Name"
        />
        <AccentField accent={accent} onChange={setAccent} />
      </View>
    </Sheet>
  );
}

/** Models the account runs that its engine does not list. */
function ExtraModelsSheet(props: {
  readonly account: HarnessSummary;
  readonly host: HostClient;
  readonly onClose: () => void;
}): ReactNode {
  const extra = useExtraModels(props.host, props.account);
  const save = (): void => {
    if (extra.changed) extra.save(props.onClose);
  };
  return (
    <Sheet
      footer={
        <PrimaryButton
          disabled={extra.saving || !extra.changed}
          label={extra.saving ? "Saving…" : "Save"}
          onPress={save}
        />
      }
      onClose={props.onClose}
      open
      title={extra.title}
    >
      <View style={styles.appearance}>
        <Field
          input={{
            autoCapitalize: "none",
            autoCorrect: false,
            onChangeText: extra.change,
            onSubmitEditing: save,
            returnKeyType: "done",
            value: extra.value,
          }}
          label={extra.title}
        />
        <AppText role="secondary" tone="muted">
          {extra.note}
        </AppText>
        {extra.error === null ? null : (
          <AppText role="secondary" tone="danger">
            {extra.error}
          </AppText>
        )}
      </View>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  appearance: { gap: space[16], paddingHorizontal: space[20], paddingTop: space[12] },
});
