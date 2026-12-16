import {
  accountSource,
  aiEngineAccountRow,
  aiEngineActions,
  aiSettingsEnvironment,
  cloudAiOffline,
  automaticUpdatesDescription,
  engineGroups,
  engineInstallRequest,
  engineInstallView,
  engineUpdateRequest,
  engineUpdatesAllowed,
  engineVersionView,
  mutationIdempotencyKey,
  unwrapRpcResult,
  type AiEngineAction,
  type EngineGroup,
  type EnvironmentSummary,
  type HostClient,
  type HostSnapshot,
} from "@opensteer/client/host";
import { useHostSelector, useUnreadableResources } from "@opensteer/client/react";
import type { TabId } from "@opensteer/core";
import * as Clipboard from "expo-clipboard";
import { useState, type ReactNode } from "react";
import { Alert } from "react-native";
import { notDone, settingsFooter, useScreenAction } from "../ui/client-feedback.js";
import type {
  AiAccountAction,
  AiAccountsForm,
  AiEngineInstallation,
} from "./settings-form.types.js";
import { useAccountSignIn } from "./use-account-sign-in.js";

interface AccountInput {
  readonly environmentId: string;
  readonly harnessInstanceId: string;
}

interface EngineInput {
  readonly driverKind: string;
  readonly environmentId: string;
}

type Accounts = Pick<HostSnapshot, "environments" | "harnesses"> & {
  readonly harnessUpdateAvailable: boolean;
};

const selectAccounts = ({
  environments,
  harnesses,
  harnessUpdateAvailable,
}: HostSnapshot): Accounts => ({
  environments,
  harnesses,
  harnessUpdateAvailable: harnessUpdateAvailable === true,
});
const sameAccounts = (left: Accounts, right: Accounts) =>
  left.environments === right.environments &&
  left.harnesses === right.harnesses &&
  left.harnessUpdateAvailable === right.harnessUpdateAvailable;

/**
 * An engine's install as a phone shows it: the version and its state on one
 * row with the one action, the Runner's detail under it, and the command to
 * run by hand where Opensteer can't or didn't.
 */
export function engineInstallationForm({
  copyResult,
  engine,
  environment,
  hostTakesUpdates,
  pending,
}: {
  readonly copyResult?: { readonly command: string; readonly copied: boolean } | null;
  readonly engine: EngineGroup;
  readonly environment: EnvironmentSummary;
  readonly hostTakesUpdates: boolean;
  /** What this screen sent that the snapshot has not caught up with. */
  readonly pending: { readonly automatic?: boolean; readonly kind?: "install" | "update" };
}): AiEngineInstallation | null {
  const lines = (...parts: readonly (string | null)[]) =>
    parts.filter((part): part is string => part !== null && part !== "").join("\n");
  const manualCommand = (command: string | null, lead: string) => {
    if (!command) return null;
    if (copyResult?.command !== command) return { command, lead };
    return { command, lead: copyResult.copied ? "Command copied." : "Couldn’t copy. Try again." };
  };
  const managed = engine.managedRuntime;
  if (engine.installation) {
    const view = engineVersionView({
      allowed: engineUpdatesAllowed(environment, hostTakesUpdates),
      installation: engine.installation,
      pending: pending.kind === "update",
    });
    return {
      action: view.update ? { kind: "update", label: view.update.label } : null,
      automatic: view.automatic
        ? {
            changeable: view.automatic.changeable,
            description: automaticUpdatesDescription(engine.engineName),
            enabled: pending.automatic ?? view.automatic.enabled,
          }
        : null,
      busy: view.updating,
      detail: lines(
        view.state,
        view.detail,
        managed ? `${managed.label} · ${managed.version}` : null,
      ),
      manualCommand: manualCommand(view.manualCommand, "To update it yourself, run"),
      modelHint: view.modelHint,
      title: managed ? `Installed CLI ${view.version}` : `Version ${view.version}`,
      tone: view.tone,
    };
  }
  if (managed)
    return {
      action: null,
      automatic: null,
      busy: false,
      detail: managed.label,
      manualCommand: null,
      modelHint: null,
      title: `Version ${managed.version}`,
      tone: "quiet",
    };
  if (!engine.install) return null;
  const view = engineInstallView({
    allowed: environment.connected && environment.harnessAuthenticationAllowed,
    install: engine.install,
    pending: pending.kind === "install",
    unavailableReason: engine.unavailableReason,
  });
  return {
    action: view.install ? { kind: "install", label: view.install.label } : null,
    automatic: null,
    busy: view.installing,
    detail: lines(view.detail),
    manualCommand: manualCommand(view.manualCommand, "To install it yourself, run"),
    modelHint: null,
    title: view.state,
    tone: view.tone,
  };
}

function primaryAction(action: AiEngineAction | null): AiAccountAction | null {
  return action?.id === "sign-in" || action?.id === "refresh-models"
    ? { id: action.id, label: action.label }
    : null;
}

function menuAction(action: AiEngineAction): readonly AiAccountAction[] {
  return action.id === "make-default" || action.id === "remove"
    ? [{ id: action.id, label: action.label }]
    : [];
}

const accountKinds = ["environment", "harness", "harness-catalog"] as const;

export function useAiAccounts(
  host: HostClient,
  /** Shows a tab of the Home's browser, where a sign-in that returns there is finished. */
  showTab?: (tabId: TabId) => void,
): {
  readonly form: AiAccountsForm;
  readonly sheet: ReactNode;
} {
  const { environments, harnesses, harnessUpdateAvailable } = useHostSelector(
    host,
    selectAccounts,
    sameAccounts,
  );
  const accountsRead = useUnreadableResources(host, accountKinds);
  const [requestedEnvironment, setRequestedEnvironment] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<string | null>(null);
  const [copyResult, setCopyResult] = useState<{ command: string; copied: boolean } | null>(null);
  const [signInFailure, setSignInFailure] = useState<string | null>(null);
  const signIn = useAccountSignIn(
    host,
    (outcome) => {
      setConfirmation(outcome.kind === "done" ? outcome.message : null);
      setSignInFailure(outcome.kind === "failed" ? outcome.message : null);
    },
    showTab ? { showTab } : {},
  );
  const hasHarness = (id: string) => host.getSnapshot().harnesses.find((row) => row.id === id);
  const refreshModels = useScreenAction(host, "harness-catalog-refresh", {
    label: "refresh the models",
    done: "refreshed",
    happened: "the models were refreshed",
    execute: async (input: AccountInput) => {
      unwrapRpcResult(await host.rpc["harness.catalog.refresh"](input));
      // The new models arrive with the next snapshot; a failed reload doesn't undo the refresh.
      void host.refresh().catch(() => undefined);
    },
    // Refreshing a catalog changes nothing else, so checking is asking again.
    reconcile: async (input) => {
      unwrapRpcResult(await host.rpc["harness.catalog.refresh"](input));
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
    execute: async (input: EngineInput & { readonly automaticUpdates: boolean }) => {
      const result = await host.dispatch(engineUpdateRequest(input));
      if (result.type !== "harness.update") throw new Error("AI engine update command mismatch.");
      void host.refresh().catch(() => undefined);
    },
    reconcile: async (input) => {
      const driver = engineDriver(input);
      const installation = driver && "installation" in driver ? driver.installation : undefined;
      if (!installation) return null;
      return installation.automaticUpdates === input.automaticUpdates
        ? { kind: "confirmed", value: undefined }
        : notDone("changed");
    },
  });
  // The engine, and what this screen sent for it, until the snapshot catches up.
  const [enginePending, setEnginePending] = useState<
    | (EngineInput & {
        readonly automatic?: boolean;
        readonly kind?: "install" | "update";
      })
    | null
  >(null);
  const actionLine =
    refreshModels.line ??
    makeDefault.line ??
    remove.line ??
    engineUpdate.line ??
    engineInstall.line ??
    automaticUpdates.line;
  const line = signInFailure
    ? { text: signInFailure, tone: "danger" as const }
    : (settingsFooter(actionLine) ?? null);
  const environment = aiSettingsEnvironment(environments, requestedEnvironment);
  const groups = environment
    ? engineGroups(
        environment,
        harnesses.filter((harness) => harness.environmentId === environment.id),
      ).map((engine) => ({
        engine,
        installation: engineInstallationForm({
          copyResult,
          engine,
          environment,
          hostTakesUpdates: harnessUpdateAvailable,
          pending:
            enginePending?.environmentId === environment.id &&
            enginePending.driverKind === engine.driverKind
              ? enginePending
              : {},
        }),
        accounts: engine.profiles.map((profile) => {
          const catalog = environment.harnessCatalogs.find(
            (candidate) => candidate.harnessInstanceId === profile.id,
          );
          const source = accountSource(environment, profile);
          return {
            actions: aiEngineActions({
              catalog,
              environment,
              profile,
              setupOpenable: true,
              source,
            }),
            profile,
            row: aiEngineAccountRow({
              catalog,
              engineName: engine.engineName,
              environment,
              profile,
              source,
              unavailableReason: engine.unavailableReason,
            }),
            source,
          };
        }),
      }))
    : [];

  const run = (
    id: string,
    action: { readonly run: (input: AccountInput) => Promise<unknown> },
    input: AccountInput,
  ): void => {
    if (busyId !== null) return;
    setBusyId(id);
    setConfirmation(null);
    setSignInFailure(null);
    dismissAll();
    void action.run(input).finally(() => setBusyId(null));
  };

  function dismissAll(): void {
    refreshModels.dismiss();
    makeDefault.dismiss();
    remove.dismiss();
    engineUpdate.dismiss();
    engineInstall.dismiss();
    automaticUpdates.dismiss();
  }

  /** Runs one engine-wide action, with every other action waiting for it. */
  const runEngine = (
    pending: NonNullable<typeof enginePending>,
    operation: () => Promise<unknown>,
  ): void => {
    if (busyId !== null) return;
    setBusyId(`engine:${pending.driverKind}`);
    setEnginePending(pending);
    setCopyResult(null);
    setConfirmation(null);
    setSignInFailure(null);
    dismissAll();
    void operation().finally(() => {
      setBusyId(null);
      setEnginePending(null);
    });
  };

  const onAction: AiAccountsForm["onAction"] = (harnessInstanceId, action) => {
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
        setConfirmation(null);
        setSignInFailure(null);
        signIn.signIn({
          environmentId,
          harnessInstanceId,
          title:
            account.source?.kind === "compatible-endpoint"
              ? `Connect ${account.profile.name}`
              : `Sign in to ${engineName}`,
          whereLabel: environment.name,
        });
        return;
      case "refresh-models":
        run(harnessInstanceId, refreshModels, { environmentId, harnessInstanceId });
        return;
      case "make-default":
        run(harnessInstanceId, makeDefault, { environmentId, harnessInstanceId });
        return;
      case "remove":
        Alert.alert(
          `Remove ${account.row.name} from ${environment.name}?`,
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
    form: {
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
          (environment?.kind === "main" && environment.managedWorkspace && !environment.connected
            ? { text: cloudAiOffline }
            : null)),
      // Held accounts stay with their controls, so whatever is too large can be removed.
      groups: (accountsRead.unreadable && !accountsRead.held ? [] : groups).map(
        ({ accounts, engine, installation }) => ({
          addable: engine.addable,
          driverKind: engine.driverKind,
          // An engine with no account says why once, unless Add account or its
          // install already does.
          empty:
            accounts.length > 0 || engine.addable || installation !== null
              ? null
              : (engine.unavailableReason ?? `No ${engine.engineName} account on this computer.`),
          installation,
          name: engine.engineName,
          rows: accounts.map(({ actions, profile, row }) => ({
            attention: row.status?.tone === "bad" ? "bad" : row.status ? "warn" : null,
            id: profile.id,
            isDefault: profile.isDefault,
            line: row.line,
            menu: actions.menu.flatMap(menuAction),
            name: row.name,
            primary: primaryAction(actions.primary),
          })),
        }),
      ),
      locationId: environment?.id ?? null,
      locations:
        environments.length > 1
          ? environments.map(({ connected, id, name }) => ({
              id,
              title: connected ? name : `${name} · Offline`,
            }))
          : [],
      onAction,
      onAutomaticUpdates: (driverKind, enabled) => {
        const group = groups.find(({ engine }) => engine.driverKind === driverKind);
        // Sent only where the installation advertises the switch and updates are allowed.
        if (!environment || !group?.installation?.automatic?.changeable) return;
        const input = { driverKind, environmentId: environment.id };
        runEngine({ ...input, automatic: enabled }, () =>
          automaticUpdates.run({ ...input, automaticUpdates: enabled }),
        );
      },
      onCopyCommand: (command) => {
        void Clipboard.setStringAsync(command)
          .catch(() => false)
          .then((copied) => setCopyResult({ command, copied }));
      },
      onEngineAction: (driverKind, kind) => {
        const group = groups.find(({ engine }) => engine.driverKind === driverKind);
        if (!environment || group?.installation?.action?.kind !== kind) return;
        const input = { driverKind, environmentId: environment.id };
        runEngine({ ...input, kind }, () =>
          kind === "install" ? engineInstall.run(input) : engineUpdate.run(input),
        );
      },
      onAdd: (driverKind) => {
        const engine = groups.find((group) => group.engine.driverKind === driverKind)?.engine;
        if (!engine || !environment) return;
        setConfirmation(null);
        setSignInFailure(null);
        signIn.addAccount(engine, environment);
      },
      onChooseLocation: (id) => {
        setCopyResult(null);
        setRequestedEnvironment(id);
      },
    },
    sheet: signIn.sheet,
  };
}
