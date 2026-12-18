import {
  accountSource,
  aiComputers,
  aiEngineAccountRow,
  aiEngineActions,
  automaticUpdatesRequest,
  automaticUpdatesView,
  cloudAiOffline,
  engineGroups,
  engineInstallRequest,
  engineInstalled,
  engineStatus,
  engineUpdateRequest,
  mutationIdempotencyKey,
  unwrapRpcResult,
  type AiEngineAction,
  type EngineStatus,
  type HostClient,
  type HostSnapshot,
} from "@opensteer/client/host";
import { useHostSelector, useUnreadableResources } from "@opensteer/client/react";
import type { TabId } from "@opensteer/core";
import * as Clipboard from "expo-clipboard";
import { useState, type ReactNode } from "react";
import { Alert, Linking } from "react-native";
import { notDone, settingsFooter, useScreenAction } from "../ui/client-feedback.js";
import type { AiAccountAction, AiAccountsForm, AiEngineStatus } from "./settings-form.types.js";
import { useAccountSignIn } from "./use-account-sign-in.js";

interface AccountInput {
  readonly environmentId: string;
  readonly harnessInstanceId: string;
}

interface EngineInput {
  readonly driverKind: string;
  readonly environmentId: string;
}

type Accounts = Pick<HostSnapshot, "environments" | "harnesses" | "machines"> & {
  readonly harnessUpdateAvailable: boolean;
};

const selectAccounts = ({
  environments,
  harnesses,
  harnessUpdateAvailable,
  machines,
}: HostSnapshot): Accounts => ({
  environments,
  harnesses,
  harnessUpdateAvailable: harnessUpdateAvailable === true,
  machines,
});
const sameAccounts = (left: Accounts, right: Accounts) =>
  left.environments === right.environments &&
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
  readonly backgroundNote: string;
  readonly form: AiAccountsForm;
  readonly sheet: ReactNode;
} {
  const { environments, harnesses, harnessUpdateAvailable, machines } = useHostSelector(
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
  const computers = aiComputers({
    environments,
    // A phone runs no tasks, so it is at none of these.
    hereId: null,
    machines,
    requestedEnvironmentId: requestedEnvironment,
  });
  const environment = computers.selected?.environment ?? null;
  const computerName = computers.selected?.name ?? "";
  const engines = environment
    ? engineGroups(
        environment,
        harnesses.filter((harness) => harness.environmentId === environment.id),
      )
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
      return {
        actions: aiEngineActions({
          catalog,
          environment: environment!,
          profile,
          setupOpenable: true,
          source,
        }),
        profile,
        row: aiEngineAccountRow({
          catalog,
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

  /** Runs one engine or computer action, with every other action waiting for it. */
  const runEngine = (id: string, operation: () => Promise<unknown>, settle: () => void): void => {
    if (busyId !== null) return;
    setBusyId(id);
    setCopyResult(null);
    setConfirmation(null);
    setSignInFailure(null);
    dismissAll();
    void operation().finally(() => {
      setBusyId(null);
      settle();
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
          whereLabel: computerName,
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
        ({ accounts, engine, status }) => ({
          addable: engine.addable,
          driverKind: engine.driverKind,
          // An engine with no account says why once, unless Add account already does.
          empty:
            accounts.length > 0 || engine.addable
              ? null
              : (engine.unavailableReason ?? `No ${engine.engineName} account on this computer.`),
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
          status,
        }),
      ),
      installable,
      automaticUpdates: automatic,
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
        setSignInFailure(null);
        signIn.addAccount(engine, { ...environment, name: computerName });
      },
      onChooseLocation: (id) => {
        setCopyResult(null);
        setRequestedEnvironment(id);
      },
    },
    sheet: signIn.sheet,
  };
}
