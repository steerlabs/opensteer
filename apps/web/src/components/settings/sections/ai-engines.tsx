import { useModelAccess, useUnreadableResources } from "@opensteer/client/react";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router";
import {
  emptyExecutionPreferences,
  harnessDriverLabel,
  type ExecutionPreferences,
  type HarnessAccentColor,
} from "@opensteer/core";
import type {
  AutomaticModelsView,
  HarnessAuthKind,
  HarnessObservedConnection,
  HostApiCommandInput,
  MachineSummary,
} from "@opensteer/protocol";
import {
  accountAppearanceRequest,
  accountCreateRequest,
  accountRefreshRequest,
  accountSource,
  aiComputers,
  aiEngineAccountRow,
  aiEngineActions,
  cloudAiOffline,
  automaticUpdatesRequest,
  automaticUpdatesView,
  backgroundModelRows,
  backgroundModelsFileError,
  backgroundModelsTitle,
  currentConnectionUsage,
  describeConnectionReset,
  directSource,
  engineGroups,
  engineInstallRequest,
  engineInstalled,
  engineStatus,
  engineUpdateRequest,
  formatCatalogFreshnessLabel,
  getAutomaticModels,
  notUsedForBackgroundWork,
  isModelServerSource,
  modelServerKey,
  mutationIdempotencyKey,
  startHarnessAuthentication,
  unwrapRpcResult,
  type AddAccountChoice,
  type AiComputer,
  type AiEngineAction,
  type AutomaticUpdatesView,
  type EngineGroup,
  type EngineManualStep,
  type EngineStatus,
  type HarnessAuthenticationRun,
  type EnvironmentSummary,
  type HarnessSummary,
  type HostClient,
  type ThreadPlacementOption,
} from "@opensteer/client/host";
import { outcomeWords, runAction } from "../../use-action.js";
import type { AddHarnessAccount } from "../../account-sign-in-dialog.js";
import { useShell } from "../../app-shell.js";
import { useHereId } from "../../computers/here.js";
import { CopyBlock } from "../../copy-block.js";
import { ExternalLink } from "../../external-link.js";
import { Icon } from "../../icon.js";
import { Popover } from "../../popover.js";
import { engineProviderId, ProviderLogo } from "../../provider-brand.js";
import { useToast } from "../../toast.js";
import {
  SectionHeader,
  SettingsError,
  SettingsGroup,
  SettingsRow,
  SettingsSelect,
  SettingsUnreadable,
} from "../primitives.js";
import { useSettingsRead } from "../use-settings-read.js";
import { AccentColorPicker, AccentDot } from "./accent-color-picker.js";
import { AddAccountDialog } from "./add-account-dialog.js";
import { AccountModels } from "./ai-account-models.js";
import { ModelSettingsDialog } from "./model-settings-dialog.js";
import {
  ModelServersPanel,
  useModelServers,
  type ModelServerConnection,
} from "./model-servers-card.js";

type HarnessCatalog = EnvironmentSummary["harnessCatalogs"][number];

const accountKinds = ["environment", "harness", "harness-catalog"] as const;

export function AiEnginesSection() {
  const {
    addHarnessAccount,
    hostClient,
    openHarnessAuthentication,
    placements,
    snapshot,
    startingEnvironmentIds,
  } = useShell();
  const toast = useToast();
  const hereId = useHereId();
  const background = useSettingsRead(() => getAutomaticModels(hostClient), "automatic-models");
  const accountsRead = useUnreadableResources(hostClient, accountKinds);
  // With no accounts held, the error alone; with some, they stay with their controls (Remove, model
  // settings) under it, so whatever is too large can be removed.
  if (accountsRead.unreadable && !accountsRead.held)
    return (
      <>
        <SectionHeader title="AI" />
        <SettingsUnreadable label="your AI accounts" onRetry={accountsRead.retry} />
      </>
    );
  return (
    <>
      <SectionHeader title="AI" />
      {accountsRead.unreadable ? (
        <SettingsUnreadable held label="your AI accounts" onRetry={accountsRead.retry} />
      ) : null}
      <AiEngineSettings
        background={
          hostClient.automaticModelsAvailable?.()
            ? { error: background.error !== null, view: background.data }
            : null
        }
        client={hostClient}
        environments={snapshot.environments}
        harnesses={snapshot.harnesses}
        hereId={hereId}
        machines={snapshot.machines}
        onAddAccount={addHarnessAccount}
        onAuthenticate={openHarnessAuthentication}
        onError={(message) => toast.error(message)}
        placements={placements}
        preferences={snapshot.executionPreferences}
        startingEnvironmentIds={startingEnvironmentIds}
        updatesAvailable={snapshot.harnessUpdateAvailable === true}
      >
        <ModelAccessSettings client={hostClient} />
      </AiEngineSettings>
    </>
  );
}

export function ModelAccessSettings({ client }: { readonly client: HostClient }) {
  const state = useModelAccess(client);
  if (!state) return null;
  return (
    <SettingsGroup heading="Model access" headingId="model-access" note={state.note}>
      <SettingsRow
        title={state.title}
        action={
          state.editing ? (
            <SettingsSelect
              disabled={state.saving}
              label="Add provider or model"
              value=""
              options={[{ value: "", label: "Add provider or model" }, ...state.choices]}
              onChange={state.add}
            />
          ) : (
            <button
              className="btn btn--small"
              type="button"
              disabled={state.saving}
              onClick={state.edit}
            >
              {state.editLabel}
            </button>
          )
        }
      />
      {state.entries.map((entry) => (
        <SettingsRow
          key={entry.label}
          title={entry.label}
          action={
            state.editing ? (
              <button
                type="button"
                className="btn btn--small btn--ghost"
                disabled={state.saving}
                aria-label={`Remove ${entry.label}`}
                onClick={entry.remove}
              >
                Remove
              </button>
            ) : null
          }
        />
      ))}
      {state.editing ? (
        <div className="card__row action-buttons">
          {state.reset ? (
            <button
              className="btn btn--small"
              disabled={state.saving}
              type="button"
              onClick={state.reset}
            >
              Allow all
            </button>
          ) : null}
          <button
            className="btn btn--ghost btn--small"
            disabled={state.saving}
            type="button"
            onClick={state.cancel}
          >
            Cancel
          </button>
          <button
            className="btn btn--primary btn--small"
            disabled={state.saving || !state.entries.length}
            type="button"
            onClick={state.save}
          >
            Save
          </button>
        </div>
      ) : null}
      <SettingsError message={state.error} />
    </SettingsGroup>
  );
}

interface BackgroundModels {
  readonly error: boolean;
  readonly view: AutomaticModelsView | null;
}

function BackgroundModelsGroup({
  error,
  note,
  view,
}: BackgroundModels & { readonly note: string }) {
  const fileError = view ? backgroundModelsFileError(view) : null;
  return (
    <SettingsGroup heading={backgroundModelsTitle} headingId="background-models" note={note}>
      {view ? (
        backgroundModelRows(view).map((row) => (
          <SettingsRow detail={row.detail} key={row.role} title={row.title} />
        ))
      ) : (
        <SettingsRow title={error ? "Background models could not be loaded." : "Loading…"} />
      )}
      {fileError ? <SettingsError message={fileError} /> : null}
    </SettingsGroup>
  );
}

function authKindLabel(authKind: HarnessAuthKind): string {
  switch (authKind) {
    case "subscription":
      return "Subscription";
    case "api-key":
      return "API key";
    case "cloud-identity":
      return "Cloud identity";
    case "none":
      return "No API key";
  }
}

/** What an account's inspector is in the middle of: renaming it, or a question before it goes. */
type AccountEdit =
  | { readonly id: string; readonly kind: "confirm-remove" }
  | { readonly id: string; readonly kind: "confirm-sign-out"; readonly connectionSlot: string }
  | { readonly id: string; readonly kind: "rename"; readonly name: string };

/** What the list has open beside it. An engine stands for its first account once it has one. */
type Selection =
  | { readonly kind: "account"; readonly id: string }
  | { readonly kind: "engine"; readonly driverKind: string }
  | { readonly kind: "servers" };

/** Where focus waits beside the list: the open item's own name. */
const detailTitleId = "ai-detail-title";

export function AiEngineSettings({
  background = null,
  children = null,
  client,
  environments,
  harnesses,
  hereId = null,
  machines = [],
  onAddAccount,
  onAuthenticate,
  onError,
  placements,
  preferences = emptyExecutionPreferences,
  startingEnvironmentIds,
  updatesAvailable = false,
}: {
  /** What runs Opensteer's own jobs; null where the Host can't say. */
  readonly background?: BackgroundModels | null;
  readonly children?: ReactNode;
  readonly client: HostClient;
  readonly environments: readonly EnvironmentSummary[];
  readonly harnesses: readonly HarnessSummary[];
  /** The computer this window is on; null in a browser, which can't say. */
  readonly hereId?: string | null;
  readonly machines?: readonly MachineSummary[];
  readonly onAddAccount: ((input: AddHarnessAccount) => void) | null;
  readonly onAuthenticate:
    ((placement: ThreadPlacementOption, options?: { readonly methodId?: string }) => void) | null;
  readonly onError: (message: string) => void;
  readonly placements: readonly ThreadPlacementOption[];
  /** The person's favorite and hidden models. */
  readonly preferences?: ExecutionPreferences;
  readonly startingEnvironmentIds?: ReadonlySet<string> | undefined;
  readonly updatesAvailable?: boolean;
}) {
  // A link from the composer names the computer it was about. The person's own
  // pick stands over it until another link arrives; with neither, the page
  // follows the main computer, however late or in whatever order computers load.
  const linkedId = useSearchParams()[0].get("location");
  const [pick, setPick] = useState<{
    readonly id: string | null;
    readonly linkedId: string | null;
  }>({ id: null, linkedId });
  const pickedId = pick.linkedId === linkedId ? pick.id : null;
  if (pick.linkedId !== linkedId) setPick({ id: null, linkedId });
  const computers = aiComputers({
    environments,
    hereId,
    machines,
    requestedEnvironmentId: pickedId ?? linkedId,
  });
  const environment = computers.selected?.environment ?? null;
  const environmentId = environment?.id ?? null;
  const computerName = computers.selected?.name ?? "";
  // Accounts settings.json keeps out of background work.
  const notUsedForBackground: readonly string[] = background?.view?.excludedAccounts ?? [];
  const [shownEnvironmentId, setShownEnvironmentId] = useState<string | null>(environmentId);
  const [selection, setSelection] = useState<Selection | null>(null);
  // On a narrow screen the list and what is open take turns.
  const [opened, setOpened] = useState(false);
  const rail = useRef<HTMLElement>(null);
  const [edit, setEdit] = useState<AccountEdit | null>(null);
  const [refreshing, setRefreshing] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  // The engine whose "Add account" needs a choice or a field before it can
  // create anything; null while no dialog is open.
  const [adding, setAdding] = useState<{
    readonly continued: boolean;
    readonly engine: EngineGroup;
  } | null>(null);
  // The server account whose models' limits are open for editing.
  const [configuringModels, setConfiguringModels] = useState<string | null>(null);
  // Computer-specific dialogs and row edits must close whenever another
  // computer takes over (including via ?location= navigation or Back/Forward).
  if (shownEnvironmentId !== environmentId) {
    setShownEnvironmentId(environmentId);
    setSelection(null);
    setOpened(false);
    setEdit(null);
    setAdding(null);
    setConfiguringModels(null);
  }
  const open = (next: Selection) => {
    setEdit(null);
    setSelection(next);
    setOpened(true);
  };
  // Where the list gives way to what it opened, focus goes along and comes back.
  const wasOpened = useRef(false);
  useEffect(() => {
    if (opened === wasOpened.current) return;
    wasOpened.current = opened;
    if (opened) {
      if (rail.current && getComputedStyle(rail.current).display === "none")
        document.getElementById(detailTitleId)?.focus();
    } else rail.current?.querySelector<HTMLElement>('[aria-current="true"]')?.focus();
  }, [opened]);
  // A server found or typed in connects in the background. Its first catalog
  // says whether it wants a key, its models, or nothing more.
  const [signInAfterCreate, setSignInAfterCreate] = useState<HarnessSummary | null>(null);
  // A new server handed to its sign-in, whose models open next if none can run.
  const [modelsAfterSignIn, setModelsAfterSignIn] = useState<string | null>(null);
  // A retry must send the exact original request, even if the response was
  // lost and the account has since appeared in the live inventory.
  const createAttempts = useRef(
    new Map<string, Extract<HostApiCommandInput, { type: "harness.create" }>>(),
  );
  const profiles = environment
    ? harnesses.filter((harness) => harness.environmentId === environment.id)
    : [];
  // A model server's accounts are listed with the server, not with the engine
  // that happens to talk to it.
  const serverProfiles = environment
    ? profiles.filter((profile) => isModelServerSource(accountSource(environment, profile)))
    : [];
  const servers = useModelServers(client, environment, serverProfiles);
  const engines = environment
    ? engineGroups(
        environment,
        profiles.filter((profile) => !serverProfiles.includes(profile)),
      )
    : [];
  // Connect on a server the computer found copies its key in with no dialog;
  // the run is kept so leaving the page stops it.
  const importRun = useRef<HarnessAuthenticationRun | null>(null);
  useEffect(() => () => importRun.current?.stop(), []);
  const configuringProfile = profiles.find((profile) => profile.id === configuringModels) ?? null;
  const configuringCatalog = environment?.harnessCatalogs.find(
    (candidate) => candidate.harnessInstanceId === configuringModels,
  );

  useEffect(() => {
    if (signInAfterCreate === null) return;
    const placement = placements.find(
      (candidate) => candidate.harnessInstanceId === signInAfterCreate.id,
    );
    const target = environments.find(
      (candidate) => candidate.id === signInAfterCreate.environmentId,
    );
    const catalog = target?.harnessCatalogs.find(
      (candidate) => candidate.harnessInstanceId === signInAfterCreate.id,
    );
    const modelSettings =
      target !== undefined && accountSource(target, signInAfterCreate)?.modelSettings === true;
    const action = !target?.connected
      ? "error"
      : createdHarnessSignInAction(
          placement,
          onAuthenticate !== null,
          catalog?.status,
          modelSettings && catalog?.status === "ready"
            ? catalog.models.some((model) => model.needsContextWindow)
            : false,
        );
    if (action === "wait") return;
    setSignInAfterCreate(null);
    // An account that is already usable — an existing CLI sign-in the Runner
    // recognises — has nothing to sign in to.
    if (action === "complete") return;
    if (action === "models") {
      setConfiguringModels(signInAfterCreate.id);
      return;
    }
    // A server whose own settings hold its key is connected with that key:
    // choosing Connect was the click the sign-in would have asked for.
    const localImport = placement?.setupMethods.find((method) => method.kind === "local-import");
    if (action === "authenticate" && placement && localImport) {
      if (modelSettings) setModelsAfterSignIn(signInAfterCreate.id);
      const name = signInAfterCreate.name;
      importRun.current?.stop();
      importRun.current = startHarnessAuthentication({
        client,
        ...(localImport.connectionSlot ? { connectionSlot: localImport.connectionSlot } : {}),
        environmentId: placement.environmentId,
        harnessInstanceId: placement.harnessInstanceId,
        methodId: localImport.methodId,
        onError: (message) => onError(`${name} isn’t ready: ${message}`),
        onReady: () => undefined,
        onSession: (session) => {
          if (session.view.kind === "failed")
            onError(`${name} isn’t ready: ${session.view.detail}`);
        },
      });
      return;
    }
    if (action === "authenticate" && placement && onAuthenticate) {
      if (modelSettings) setModelsAfterSignIn(signInAfterCreate.id);
      onAuthenticate(placement);
      return;
    }
    onError(
      `${signInAfterCreate.name} isn’t ready: ${placement?.detail ?? "This agent is unavailable"}`,
    );
  }, [client, environments, onAuthenticate, onError, placements, signInAfterCreate]);

  // A new server signed in to goes on to its models once, if none can run yet.
  useEffect(() => {
    if (modelsAfterSignIn === null) return;
    const target = environments.find((candidate) =>
      candidate.harnessCatalogs.some((catalog) => catalog.harnessInstanceId === modelsAfterSignIn),
    );
    const catalog = target?.harnessCatalogs.find(
      (candidate) => candidate.harnessInstanceId === modelsAfterSignIn,
    );
    if (
      target?.connected &&
      (catalog?.status === "authentication-required" || catalog?.status === "preparing")
    )
      return;
    setModelsAfterSignIn(null);
    if (
      target?.connected &&
      catalog?.status === "ready" &&
      catalog.models.some((model) => model.needsContextWindow)
    )
      setConfiguringModels(modelsAfterSignIn);
  }, [environments, modelsAfterSignIn]);

  /** Runs one profile operation with shared pending/error handling. */
  const run = (key: string, operation: () => Promise<unknown>, onDone?: () => void) => {
    if (pending) return;
    setPending(key);
    void runAction(client, {
      label: "change this account",
      done: "changed",
      happened: "this account changed",
      execute: operation,
    }).then((outcome) => {
      if (outcome.kind === "confirmed") onDone?.();
      else onError(outcomeWords(outcome) ?? "");
      setPending(null);
    });
  };

  const createRequest = (
    target: EnvironmentSummary,
    engine: Pick<EngineGroup, "driverKind" | "engineName">,
    choice: AddAccountChoice,
    accentColor: HarnessAccentColor | null = null,
  ) =>
    accountCreateRequest({
      accentColor,
      choice,
      driverKind: engine.driverKind,
      engineName: engine.engineName,
      environmentId: target.id,
      harnesses,
    });

  const startAdding = (
    engine: EngineGroup,
    choice: AddAccountChoice,
    continued: boolean,
    accentColor: HarnessAccentColor | null = null,
  ) => {
    if (!environment || !onAddAccount) return;
    setEdit(null);
    onAddAccount({
      continued,
      onAdded: (id) => open({ id, kind: "account" }),
      ...(engine.sources.length > 1
        ? { otherSources: () => setAdding({ continued: true, engine }) }
        : {}),
      request: createRequest(environment, engine, choice, accentColor),
      title: `Add ${engine.engineName} account`,
      whereLabel: computerName,
    });
  };

  const connectServer = (
    engine: Pick<EngineGroup, "driverKind" | "engineName">,
    choice: AddAccountChoice,
    options: { readonly onCreated: () => void; readonly pendingKey: string },
  ) => {
    if (!environment || pending || signInAfterCreate) return;
    // The key stands for one exact request — engine, source and fields — so
    // a retry lands on the account the first attempt created and a different
    // choice is never mistaken for a replay of it.
    const attempt = `${environment.id}:${engine.driverKind}:${choice.source.sourceId}:${JSON.stringify(choice.fields)}`;
    setEdit(null);
    const request =
      createAttempts.current.get(attempt) ?? createRequest(environment, engine, choice);
    createAttempts.current.set(attempt, request);
    run(options.pendingKey, async () => {
      const result = await client.dispatch(request);
      if (result.type !== "harness.create") {
        throw new Error("AI engine create command mismatch.");
      }
      createAttempts.current.delete(attempt);
      setSignInAfterCreate(result.harness);
      open({ id: result.harness.id, kind: "account" });
      options.onCreated();
    });
  };

  /** A server found on the computer, or checked at an address, becomes an account of its engine. */
  const connectModelServer = (connection: ModelServerConnection, onConnected: () => void) =>
    connectServer(
      {
        driverKind: connection.engine.driverKind,
        engineName: harnessDriverLabel(connection.engine.driverKind),
      },
      {
        fields: { baseUrl: connection.baseUrl, runtime: connection.runtime },
        source: connection.engine.source,
      },
      {
        onCreated: onConnected,
        pendingKey: `connect:${modelServerKey(connection.runtime, connection.baseUrl)}`,
      },
    );

  /**
   * One source with nothing to type creates straight away; anything else
   * asks first. The question is only ever "which source" and "its fields".
   */
  const addAccount = (engine: EngineGroup) => {
    const direct = directSource(engine.sources);
    if (direct) {
      startAdding(engine, { fields: {}, source: direct }, false);
      return;
    }
    setAdding({ continued: false, engine });
  };

  const installEngine = (engine: EngineGroup) => {
    if (!environment || pending || !engine.install) return;
    run(`install:${environment.id}:${engine.driverKind}`, async () => {
      const result = await client.dispatch(
        engineInstallRequest({ driverKind: engine.driverKind, environmentId: environment.id }),
      );
      if (result.type !== "harness.install") throw new Error("AI engine install command mismatch.");
      await client.refresh();
    });
  };

  const updateEngine = (engine: EngineGroup) => {
    if (!environment || pending || !engine.installation) return;
    run(`update:${environment.id}:${engine.driverKind}`, async () => {
      const result = await client.dispatch(
        engineUpdateRequest({ driverKind: engine.driverKind, environmentId: environment.id }),
      );
      if (result.type !== "harness.update") throw new Error("AI engine update command mismatch.");
      await client.refresh();
    });
  };

  const setAutomaticUpdates = (enabled: boolean) => {
    if (!environment || pending) return;
    run(`automatic:${environment.id}:${enabled}`, async () => {
      const result = await client.dispatch(
        automaticUpdatesRequest({ enabled, environmentId: environment.id }),
      );
      if (result.type !== "harness.automaticUpdates.set")
        throw new Error("Automatic updates command mismatch.");
      await client.refresh();
    });
  };

  const signOut = (profile: HarnessSummary, connectionSlot: string) =>
    run(
      `logout:${profile.id}`,
      async () => {
        await client.dispatch({
          connectionSlot,
          environmentId: profile.environmentId,
          harnessInstanceId: profile.id,
          idempotencyKey: mutationIdempotencyKey(`harness-logout:${profile.id}`),
          type: "harness.authentication.logout",
        });
        await client.refresh();
      },
      () => setEdit(null),
    );

  const refreshCatalog = async (profile: HarnessSummary) => {
    unwrapRpcResult(
      await client.rpc["harness.catalog.refresh"]({
        environmentId: profile.environmentId,
        harnessInstanceId: profile.id,
      }),
    );
    await client.refresh();
  };

  /** Asks every account on this computer again, now, whatever was read a moment ago. */
  const refreshAll = (environmentId: string) => {
    setRefreshing(environmentId);
    if (servers.manageable) servers.lookAgain();
    void runAction(client, {
      label: "refresh these accounts",
      done: "refreshed",
      happened: "these accounts were refreshed",
      execute: async () => {
        unwrapRpcResult(
          await client.rpc["harness.catalog.refresh"](
            accountRefreshRequest({ environmentId, force: true }),
          ),
        );
        await client.refresh();
      },
    }).then((outcome) => {
      if (outcome.kind !== "confirmed") onError(outcomeWords(outcome) ?? "");
      setRefreshing(null);
    });
  };

  useEffect(() => {
    const check = () => {
      for (const candidate of environment?.harnessCatalogs ?? []) {
        if (candidate.status !== "authentication-required" || candidate.setupMethods.length > 0) {
          continue;
        }
        const profile = harnesses.find(({ id }) => id === candidate.harnessInstanceId);
        if (profile) void refreshCatalog(profile).catch(() => undefined);
      }
    };
    window.addEventListener("focus", check);
    return () => window.removeEventListener("focus", check);
  });

  // A step's button goes away once it starts, and an installed engine's inspector may become its
  // account's. Focus waits on the open item's name unless the person moved on.
  const followingStep = useRef(false);
  useEffect(() => {
    if (!followingStep.current) return;
    const active = document.activeElement;
    if (active !== null && active !== document.body) {
      followingStep.current = active.id === detailTitleId;
      return;
    }
    document.getElementById(detailTitleId)?.focus({ preventScroll: true });
  });

  const makeDefault = (profile: HarnessSummary) =>
    run(`default:${profile.id}`, () =>
      client.dispatch({
        environmentId: profile.environmentId,
        harnessInstanceId: profile.id,
        idempotencyKey: mutationIdempotencyKey(`harness-default:${profile.id}`),
        type: "harness.default.set",
      }),
    );
  const toggleEnabled = (profile: HarnessSummary) =>
    run(`enabled:${profile.id}`, () =>
      client.dispatch({
        enabled: !profile.enabled,
        environmentId: profile.environmentId,
        harnessInstanceId: profile.id,
        idempotencyKey: mutationIdempotencyKey(`harness-enabled:${profile.id}`),
        type: "harness.enabled.set",
      }),
    );
  const remove = (profile: HarnessSummary) =>
    run(
      `remove:${profile.id}`,
      () =>
        client.dispatch({
          environmentId: profile.environmentId,
          harnessInstanceId: profile.id,
          idempotencyKey: mutationIdempotencyKey(`harness-delete:${profile.id}`),
          type: "harness.delete",
        }),
      () => setEdit(null),
    );
  const recolor = (profile: HarnessSummary, accentColor: HarnessAccentColor | null) =>
    run(`color:${profile.id}`, () =>
      client.dispatch(
        accountAppearanceRequest({
          accentColor,
          environmentId: profile.environmentId,
          harnessInstanceId: profile.id,
          name: profile.name,
        }),
      ),
    );

  const rename = (profile: HarnessSummary, name: string) => {
    const next = name.trim();
    if (!next || pending !== null) return;
    if (next === profile.name) {
      setEdit(null);
      return;
    }
    // Two accounts of one engine with one name would read the same wherever
    // an account is named, so the collision is refused here, where it is made.
    const taken = harnesses.some(
      (harness) =>
        harness.id !== profile.id &&
        harness.environmentId === profile.environmentId &&
        harness.driverKind === profile.driverKind &&
        harness.name.trim().toLocaleLowerCase() === next.toLocaleLowerCase(),
    );
    if (taken) {
      onError(
        `Another ${harnessDriverLabel(profile.driverKind)} account here is already called “${next}”.`,
      );
      return;
    }
    run(
      `rename:${profile.id}`,
      () =>
        client.dispatch(
          accountAppearanceRequest({
            environmentId: profile.environmentId,
            harnessInstanceId: profile.id,
            name: next,
          }),
        ),
      () => setEdit(null),
    );
  };

  const backgroundModels = background ? (
    <BackgroundModelsGroup {...background} note={computers.backgroundNote} />
  ) : null;

  if (!environment) {
    return (
      <>
        <div className="card">
          <p className="card__empty">No computer is attached to this Opensteer yet.</p>
        </div>
        {children}
        {backgroundModels}
      </>
    );
  }

  const pendingStep = (engine: EngineGroup) =>
    pending === `install:${environment.id}:${engine.driverKind}`
      ? "install"
      : pending === `update:${environment.id}:${engine.driverKind}`
        ? "update"
        : null;
  const statusOf = (engine: EngineGroup) =>
    engineStatus({
      engine,
      environment,
      hostTakesUpdates: updatesAvailable,
      pending: pendingStep(engine),
    });
  const installed = engines.filter(engineInstalled);
  const installable = engines.filter((engine) => !engineInstalled(engine));
  const automaticUpdates = automaticUpdatesView({
    engines,
    environment,
    pending: pending?.startsWith(`automatic:${environment.id}:`) ? pending.endsWith(":true") : null,
  });
  const addDisabled = pending !== null || signInAfterCreate !== null;
  const stepEngine = (engine: EngineGroup, kind: "install" | "update") => {
    followingStep.current = true;
    document.getElementById(detailTitleId)?.focus({ preventScroll: true });
    if (kind === "install") installEngine(engine);
    else updateEngine(engine);
  };

  /** Everything one account's row and inspector say, worked out once. */
  const describe = (profile: HarnessSummary) => {
    const engine = engines.find(({ driverKind }) => driverKind === profile.driverKind);
    const catalog = environment.harnessCatalogs.find(
      (candidate) => candidate.harnessInstanceId === profile.id,
    );
    const source = accountSource(environment, profile);
    const engineName = harnessDriverLabel(profile.driverKind);
    const placement = placements.find(
      (candidate) =>
        candidate.environmentId === environment.id && candidate.harnessInstanceId === profile.id,
    );
    const { menu, primary } = aiEngineActions({
      catalog,
      environment,
      profile,
      setupOpenable: placement?.setupAvailable === true && onAuthenticate !== null,
      source,
    });
    return {
      actions: primary ? [primary, ...menu] : menu,
      catalog,
      engine,
      engineName,
      placement,
      profile,
      row: aiEngineAccountRow({
        catalog,
        engineName,
        environment,
        profile,
        source,
        unavailableReason: engine?.unavailableReason ?? null,
      }),
      source,
    };
  };

  const serversListed = servers.manageable || serverProfiles.length > 0;
  /** What is open, or the first thing worth opening when that is gone. */
  const resolve = (wanted: Selection | null): Selection | null => {
    if (wanted?.kind === "account" && profiles.some(({ id }) => id === wanted.id)) return wanted;
    if (wanted?.kind === "servers" && serversListed) return wanted;
    if (wanted?.kind === "engine") {
      const engine = engines.find(({ driverKind }) => driverKind === wanted.driverKind);
      if (engine?.profiles[0]) return { id: engine.profiles[0].id, kind: "account" };
      if (engine) return wanted;
    }
    const first = installed.find((engine) => engine.profiles.length > 0) ?? installed[0];
    if (first) return resolve({ driverKind: first.driverKind, kind: "engine" });
    if (serversListed) return { kind: "servers" };
    return installable[0] ? { driverKind: installable[0].driverKind, kind: "engine" } : null;
  };
  const current = resolve(selection);
  const currentProfile =
    current?.kind === "account" ? profiles.find(({ id }) => id === current.id) : undefined;
  const currentEngine =
    current?.kind === "engine"
      ? engines.find(({ driverKind }) => driverKind === current.driverKind)
      : undefined;

  const accountItem = (profile: HarnessSummary) => {
    const { row } = describe(profile);
    return (
      <li key={profile.id}>
        <RailItem
          current={current?.kind === "account" && current.id === profile.id}
          lead={<AccentDot color={profile.accentColor} />}
          name={row.name}
          onSelect={() => open({ id: profile.id, kind: "account" })}
          status={accountRailStatus(row.status)}
        />
      </li>
    );
  };
  const installation = (engine: EngineGroup) => (
    <EngineInstallation
      automatic={
        engine.installation?.automaticUpdates !== undefined && automaticUpdates ? (
          <AutomaticUpdatesSetting
            busy={pending !== null}
            onChange={setAutomaticUpdates}
            view={automaticUpdates}
          />
        ) : null
      }
      busy={pending !== null}
      key={engine.driverKind}
      onStep={(kind) => stepEngine(engine, kind)}
      status={statusOf(engine)}
    />
  );

  const accountDetail = (profile: HarnessSummary) => {
    const account = describe(profile);
    const { actions, catalog, engine, engineName, placement, row } = account;
    const offers = (id: AiEngineAction["id"]) => actions.find((action) => action.id === id);
    const state = edit?.id === profile.id ? edit : null;
    const busy = pending !== null;
    const modelsAction = offers("models");
    const status = engine ? statusOf(engine) : null;
    return (
      <>
        <header className="ai-detail__head">
          <EngineMark driverKind={profile.driverKind} server={row.server} />
          <div className="ai-detail__heading">
            {state?.kind === "rename" ? (
              <RenameForm
                busy={busy}
                name={state.name}
                onCancel={() => setEdit(null)}
                onChange={(name) => setEdit({ ...state, name })}
                onSave={() => rename(profile, state.name)}
                saving={pending === `rename:${profile.id}`}
              />
            ) : (
              <div className="ai-detail__title-row">
                <h2 className="ai-detail__title" id={detailTitleId} tabIndex={-1}>
                  {row.name}
                </h2>
                {offers("rename") ? (
                  <button
                    aria-label={`Rename ${row.name}`}
                    className="icon-btn icon-btn--small"
                    disabled={busy}
                    onClick={() => setEdit({ id: profile.id, kind: "rename", name: profile.name })}
                    title="Rename"
                    type="button"
                  >
                    <Icon name="pencil" />
                  </button>
                ) : null}
              </div>
            )}
            <p className="ai-detail__facts">
              <StatusWord status={accountRailStatus(row.status)} />
              {row.name !== engineName ? <span>{engineName}</span> : null}
              {profile.isDefault ? <span>Default</span> : null}
              {notUsedForBackground.includes(profile.id) ? (
                <span>{notUsedForBackgroundWork}</span>
              ) : null}
            </p>
          </div>
          <div className="ai-detail__actions">
            <AccountMenu
              disabled={busy}
              items={actions.filter(({ id }) => id === "make-default" || id === "remove")}
              label={`More actions for ${row.name}`}
              onSelect={(action) =>
                action.id === "make-default"
                  ? makeDefault(profile)
                  : setEdit({ id: profile.id, kind: "confirm-remove" })
              }
            />
            {offers("toggle-enabled") ? (
              <input
                aria-disabled={busy || undefined}
                aria-label={`Use ${row.name}`}
                checked={profile.enabled}
                className="switch"
                onChange={() => toggleEnabled(profile)}
                role="switch"
                type="checkbox"
              />
            ) : null}
          </div>
        </header>
        {state?.kind === "confirm-remove" ? (
          <ConfirmNotice
            busy={busy}
            label={pending === `remove:${profile.id}` ? "Removing…" : "Remove"}
            onCancel={() => setEdit(null)}
            onConfirm={() => remove(profile)}
          >
            {profile.stateKind === "ambient"
              ? `Remove this account from ${computerName}? The ${engineName} CLI there stays signed in.`
              : `Remove this account from ${computerName}? Its sign-in is deleted.`}{" "}
            An account an active task is using can’t be removed.
          </ConfirmNotice>
        ) : null}
        {offers("rename") ? (
          <div className="ai-detail__color">
            <span>Color</span>
            <AccentColorPicker
              disabled={busy}
              onChange={(color) => recolor(profile, color)}
              value={profile.accentColor ?? null}
            />
          </div>
        ) : null}
        <AccountConnection
          account={account}
          busy={busy}
          confirming={
            state?.kind === "confirm-sign-out" ? (
              <ConfirmNotice
                busy={busy}
                label={pending === `logout:${profile.id}` ? "Signing out…" : "Sign out"}
                onCancel={() => setEdit(null)}
                onConfirm={() => signOut(profile, state.connectionSlot)}
              >
                This signs the {engineName} CLI on {computerName} out too.
              </ConfirmNotice>
            ) : null
          }
          onRefresh={() => run(`refresh:${profile.id}`, () => refreshCatalog(profile))}
          onSignIn={(methodId) => {
            if (placement && onAuthenticate)
              onAuthenticate(placement, ...(methodId ? [{ methodId }] : []));
          }}
          onSignOut={(connectionSlot) => {
            if (profile.stateKind === "ambient")
              setEdit({ connectionSlot, id: profile.id, kind: "confirm-sign-out" });
            else signOut(profile, connectionSlot);
          }}
          refreshing={pending === `refresh:${profile.id}`}
        />
        {catalog?.status === "ready" && (catalog.updateRequiredModels?.length ?? 0) > 0 ? (
          <div className="notice notice--accent ai-detail__notice" role="status">
            <div>{updateRequiredWords(engineName, catalog.updateRequiredModels)}</div>
            {engine && status?.action?.kind === "update" ? (
              <button
                className="btn btn--small"
                disabled={busy}
                onClick={() => stepEngine(engine, "update")}
                type="button"
              >
                Update
              </button>
            ) : null}
          </div>
        ) : null}
        {catalog?.status === "ready" && profile.enabled && placement ? (
          <AccountModels
            actions={
              <span className="ai-detail__section-actions">
                {modelsAction ? (
                  <button
                    className={`btn btn--small${actions[0] === modelsAction ? " btn--primary" : ""}`}
                    onClick={() => setConfiguringModels(profile.id)}
                    type="button"
                  >
                    {actions[0] === modelsAction ? modelsAction.label : "Context sizes"}
                  </button>
                ) : null}
                {offers("refresh-models") ? (
                  <button
                    aria-label="Refresh models"
                    className="icon-btn icon-btn--small"
                    disabled={busy}
                    onClick={() => run(`refresh:${profile.id}`, () => refreshCatalog(profile))}
                    title="Refresh models"
                    type="button"
                  >
                    {pending === `refresh:${profile.id}` ? (
                      <span aria-hidden className="spinner" />
                    ) : (
                      <Icon name="reload" />
                    )}
                  </button>
                ) : null}
              </span>
            }
            catalog={catalog}
            client={client}
            onError={onError}
            placement={placement}
            preferences={preferences}
          />
        ) : modelsAction ? (
          <section aria-label="Models" className="ai-detail__section">
            <button
              className="btn btn--small ai-detail__start"
              onClick={() => setConfiguringModels(profile.id)}
              type="button"
            >
              Context sizes
            </button>
          </section>
        ) : null}
        {engine && !row.server ? installation(engine) : null}
      </>
    );
  };

  const engineDetail = (engine: EngineGroup) => (
    <>
      <header className="ai-detail__head">
        <EngineMark driverKind={engine.driverKind} />
        <div className="ai-detail__heading">
          <h2 className="ai-detail__title" id={detailTitleId} tabIndex={-1}>
            {engine.engineName}
          </h2>
          <p className="ai-detail__facts">
            {engineInstalled(engine) ? "No account" : "Not installed"}
          </p>
        </div>
        {engine.addable ? (
          <button
            className="btn btn--primary"
            disabled={addDisabled || statusOf(engine).working}
            onClick={() => addAccount(engine)}
            type="button"
          >
            Add account
          </button>
        ) : null}
      </header>
      {installation(engine)}
    </>
  );

  // As old as its oldest answer, which for models kept through a failed check
  // is the last time they were read, not the check.
  const freshness = formatCatalogFreshnessLabel(
    environment.harnessCatalogs
      .map((catalog) => ({
        capturedAt: catalog.capturedAt ?? null,
        lastReadyAt: catalog.lastReadyAt ?? null,
        retained: catalog.status === "ready" && catalog.retained === true,
      }))
      .flatMap((answer) => {
        const read = (answer.retained ? answer.lastReadyAt : null) ?? answer.capturedAt;
        return read ? [{ answer, read }] : [];
      })
      .sort((a, b) => Date.parse(a.read) - Date.parse(b.read))[0]?.answer,
  );

  return (
    <>
      {adding ? (
        <AddAccountDialog
          continued={adding.continued}
          engineName={adding.engine.engineName}
          onClose={() => setAdding(null)}
          onSubmit={(choice, accentColor) => {
            setAdding(null);
            startAdding(adding.engine, choice, true, accentColor);
          }}
          sources={adding.engine.sources}
          whereLabel={computerName}
        />
      ) : null}
      {configuringProfile ? (
        <ModelSettingsDialog
          catalog={configuringCatalog}
          client={client}
          connected={environment.connected}
          key={configuringProfile.id}
          onClose={() => setConfiguringModels(null)}
          onRefresh={() => refreshCatalog(configuringProfile)}
          profile={configuringProfile}
        />
      ) : null}
      <div className="ai-bar">
        <ComputerTabs
          computers={computers.options}
          onSelect={(id) => setPick({ id, linkedId })}
          selectedId={environment.id}
          starting={startingEnvironmentIds}
        />
        <div className="ai-bar__actions">
          {freshness ? <span className="ai-bar__checked">{freshness}</span> : null}
          {environment.harnessAuthenticationAllowed ? (
            <button
              className="btn btn--ghost btn--small"
              disabled={!environment.connected || refreshing !== null}
              onClick={() => refreshAll(environment.id)}
              type="button"
            >
              {refreshing === environment.id ? (
                <span aria-hidden className="spinner" />
              ) : (
                <Icon name="reload" />
              )}
              Refresh all
            </button>
          ) : null}
          <Link className="btn btn--ghost btn--small" to="/settings/devices">
            <Icon name="devices" />
            {computers.options.length > 1 ? "Computers" : "Connect device"}
          </Link>
        </div>
      </div>
      {environment.kind === "main" && environment.managedWorkspace && !environment.connected ? (
        <p className="settings-footnote" role="status">
          {cloudAiOffline}
        </p>
      ) : null}
      {signInAfterCreate ? (
        <div className="notice" role="status">
          <span>Connecting {signInAfterCreate.name}…</span>{" "}
          <button
            className="btn btn--ghost btn--small"
            onClick={() => setSignInAfterCreate(null)}
            type="button"
          >
            Hide
          </button>
        </div>
      ) : null}
      {current === null ? (
        <div className="card">
          <p className="card__empty">
            {environment.connected
              ? `${computerName} has no agents installed.`
              : `Reconnect ${computerName} to see its agents.`}
          </p>
        </div>
      ) : (
        <div className="ai-workbench" data-opened={opened || undefined}>
          <nav aria-label="AI accounts" className="ai-rail" ref={rail}>
            {installed.map((engine) => {
              const status = statusOf(engine);
              return (
                <section
                  aria-labelledby={`ai-engine-${engine.driverKind}`}
                  className="ai-rail__group"
                  key={engine.driverKind}
                >
                  <div className="ai-rail__head">
                    <RailItem
                      current={currentEngine === engine}
                      head
                      lead={<EngineMark driverKind={engine.driverKind} />}
                      name={engine.engineName}
                      nameId={`ai-engine-${engine.driverKind}`}
                      onSelect={() => open({ driverKind: engine.driverKind, kind: "engine" })}
                      status={engineRailStatus(status)}
                    />
                    {engine.addable ? (
                      <button
                        aria-label={`Add account for ${engine.engineName}`}
                        className="icon-btn icon-btn--small"
                        disabled={addDisabled || status.working}
                        onClick={() => addAccount(engine)}
                        title="Add account"
                        type="button"
                      >
                        <Icon name="plus" />
                      </button>
                    ) : null}
                  </div>
                  {engine.profiles.length > 0 ? <ul>{engine.profiles.map(accountItem)}</ul> : null}
                </section>
              );
            })}
            {serversListed ? (
              <section
                aria-labelledby="ai-servers"
                className="ai-rail__group ai-rail__group--apart"
              >
                <div className="ai-rail__head">
                  <RailItem
                    current={current.kind === "servers"}
                    head
                    lead={<EngineMark server />}
                    name="Model servers"
                    nameId="ai-servers"
                    onSelect={() => open({ kind: "servers" })}
                    status={
                      servers.found.length > 0
                        ? { label: `${servers.found.length} found`, tone: "accent" }
                        : null
                    }
                  />
                </div>
                {serverProfiles.length > 0 ? <ul>{serverProfiles.map(accountItem)}</ul> : null}
              </section>
            ) : null}
            {installable.length > 0 ? (
              <section
                aria-labelledby="ai-not-installed"
                className="ai-rail__group ai-rail__group--apart"
              >
                <h3 className="ai-rail__label" id="ai-not-installed">
                  Not installed
                </h3>
                <ul>
                  {installable.map((engine) => {
                    const status = statusOf(engine);
                    return (
                      <li className="ai-rail__head" key={engine.driverKind}>
                        <RailItem
                          current={currentEngine === engine}
                          lead={<EngineMark driverKind={engine.driverKind} />}
                          name={engine.engineName}
                          onSelect={() => open({ driverKind: engine.driverKind, kind: "engine" })}
                          status={
                            status.working || status.tone === "bad"
                              ? engineRailStatus(status)
                              : null
                          }
                        />
                        {status.action ? (
                          <button
                            aria-label={status.action.accessibleLabel}
                            className="btn btn--ghost btn--small"
                            disabled={pending !== null}
                            onClick={() => {
                              open({ driverKind: engine.driverKind, kind: "engine" });
                              stepEngine(engine, "install");
                            }}
                            type="button"
                          >
                            {status.action.label}
                          </button>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              </section>
            ) : null}
          </nav>
          <section aria-labelledby={detailTitleId} className="ai-detail">
            <button
              className="btn btn--ghost btn--small ai-detail__back"
              onClick={() => setOpened(false)}
              type="button"
            >
              <Icon name="chevron-left" />
              All accounts
            </button>
            {currentProfile ? (
              <div className="ai-detail__body" key={currentProfile.id}>
                {accountDetail(currentProfile)}
              </div>
            ) : currentEngine ? (
              <div className="ai-detail__body" key={currentEngine.driverKind}>
                {engineDetail(currentEngine)}
              </div>
            ) : (
              <div className="ai-detail__body">
                <ModelServersPanel
                  client={client}
                  computerName={computerName}
                  connecting={
                    pending?.startsWith("connect:") ? pending.slice("connect:".length) : null
                  }
                  disabled={addDisabled}
                  environment={environment}
                  key={environment.id}
                  mark={<EngineMark server />}
                  onConnect={connectModelServer}
                  servers={servers}
                  titleId={detailTitleId}
                />
              </div>
            )}
          </section>
        </div>
      )}
      {children}
      {backgroundModels}
    </>
  );
}

/** The computers whose accounts this page shows, and whether each is there. */
function ComputerTabs({
  computers,
  onSelect,
  selectedId,
  starting,
}: {
  readonly computers: readonly AiComputer[];
  readonly onSelect: (id: string) => void;
  readonly selectedId: string;
  readonly starting: ReadonlySet<string> | undefined;
}) {
  const words = (computer: AiComputer) => (
    <>
      <span
        aria-hidden
        className={`settings-engine__dot settings-engine__dot--${
          computer.environment.connected ? "ok" : starting?.has(computer.id) ? "accent" : "quiet"
        }`}
      />
      <span>{computer.name}</span>
      {/* Its role and any trouble, which its label already says after its name. */}
      <span className="ai-computer__note">
        {starting?.has(computer.id) && !computer.environment.connected
          ? " · Starting"
          : computer.label.slice(computer.name.length)}
      </span>
    </>
  );
  if (computers.length === 1)
    return <p className="ai-computer ai-computer--only">{words(computers[0]!)}</p>;
  return (
    <div aria-label="Computer" className="ai-bar__computers" role="group">
      {computers.map((computer) => (
        <button
          aria-pressed={computer.id === selectedId}
          className="ai-computer"
          key={computer.id}
          onClick={() => onSelect(computer.id)}
          type="button"
        >
          {words(computer)}
        </button>
      ))}
    </div>
  );
}

interface RailStatus {
  readonly label: string;
  readonly tone: EngineStatus["tone"] | "warn";
  readonly working?: boolean;
}

/** An account's state in the list's one or two words. */
function accountRailStatus(status: ReturnType<typeof aiEngineAccountRow>["status"]): RailStatus {
  switch (status?.label) {
    case undefined:
      return { label: "Ready", tone: "ok" };
    case "Sign in required":
      return { label: "Sign in", tone: "warn" };
    case "Update available":
      return { label: "Update", tone: "accent" };
    case "Off":
    case "Offline":
    case "Preparing":
    case "Starting":
      return { label: status!.label, tone: "quiet" };
    default:
      return { label: status!.label, tone: status!.tone };
  }
}

/** An engine says something in the list only when there is a step to take, or one under way. */
function engineRailStatus(status: EngineStatus): RailStatus | null {
  if (status.working) return { label: status.label ?? "Updating…", tone: "accent", working: true };
  if (status.tone === "bad") return { label: "Failed", tone: "bad" };
  return status.label === "Update available" ? { label: "Update", tone: "accent" } : null;
}

function StatusWord({ status }: { readonly status: RailStatus }) {
  return (
    <span className={`ai-status ai-status--${status.tone}`}>
      {status.working ? (
        <span aria-hidden className="spinner spinner--tiny" />
      ) : (
        <span aria-hidden className={`settings-engine__dot settings-engine__dot--${status.tone}`} />
      )}
      <span className="ai-status__label">{status.label}</span>
    </span>
  );
}

function RailItem({
  current,
  head = false,
  lead,
  name,
  nameId,
  onSelect,
  status,
}: {
  readonly current: boolean;
  /** Names the engine the accounts under it belong to. */
  readonly head?: boolean;
  readonly lead: ReactNode;
  readonly name: string;
  readonly nameId?: string;
  readonly onSelect: () => void;
  readonly status: RailStatus | null;
}) {
  return (
    <button
      aria-current={current || undefined}
      className={`ai-rail__item${head ? " ai-rail__item--head" : ""}`}
      onClick={onSelect}
      type="button"
    >
      {lead}
      <span className="ai-rail__name" id={nameId} title={name}>
        {name}
      </span>
      {status ? <StatusWord status={status} /> : null}
    </button>
  );
}

function RenameForm({
  busy,
  name,
  onCancel,
  onChange,
  onSave,
  saving,
}: {
  readonly busy: boolean;
  readonly name: string;
  readonly onCancel: () => void;
  readonly onChange: (name: string) => void;
  readonly onSave: () => void;
  readonly saving: boolean;
}) {
  return (
    <form
      className="ai-detail__rename"
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        onSave();
      }}
    >
      <h2 className="visually-hidden" id={detailTitleId}>
        Rename account
      </h2>
      <input
        aria-label="Account name"
        autoFocus
        className="text-input"
        disabled={busy}
        maxLength={120}
        onChange={(event) => onChange(event.target.value)}
        onFocus={(event) => event.target.select()}
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          event.stopPropagation();
          onCancel();
        }}
        required
        value={name}
      />
      <button className="btn btn--primary btn--small" disabled={busy || !name.trim()} type="submit">
        {saving ? "Saving…" : "Save"}
      </button>
      <button
        className="btn btn--ghost btn--small"
        disabled={busy}
        onClick={onCancel}
        type="button"
      >
        Cancel
      </button>
    </form>
  );
}

/** A question asked where its button was, before something is taken away. */
function ConfirmNotice({
  busy,
  children,
  label,
  onCancel,
  onConfirm,
}: {
  readonly busy: boolean;
  readonly children: ReactNode;
  readonly label: string;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}) {
  return (
    <div className="notice ai-detail__confirm" role="group" aria-label="Confirm">
      <div>{children}</div>
      <span className="ai-detail__section-actions">
        <button
          autoFocus
          className="btn btn--ghost btn--small"
          disabled={busy}
          onClick={onCancel}
          type="button"
        >
          Cancel
        </button>
        <button
          className="btn btn--destructive btn--small"
          disabled={busy}
          onClick={onConfirm}
          type="button"
        >
          {label}
        </button>
      </span>
    </div>
  );
}

interface DescribedAccount {
  readonly actions: readonly AiEngineAction[];
  readonly catalog: HarnessCatalog | undefined;
  readonly engineName: string;
  readonly placement: ThreadPlacementOption | undefined;
  readonly profile: HarnessSummary;
  readonly row: ReturnType<typeof aiEngineAccountRow>;
  readonly source: ReturnType<typeof accountSource>;
}

/** Who the account is signed in as and what is left of its plan, or the way to sign in. */
function AccountConnection({
  account: { actions, catalog, engineName, placement, profile, row, source },
  busy,
  confirming,
  onRefresh,
  onSignIn,
  onSignOut,
  refreshing,
}: {
  readonly account: DescribedAccount;
  readonly busy: boolean;
  readonly confirming: ReactNode;
  readonly onRefresh: () => void;
  readonly onSignIn: (methodId?: string) => void;
  readonly onSignOut: (connectionSlot: string) => void;
  readonly refreshing: boolean;
}) {
  const signIn = actions.some(({ id }) => id === "sign-in");
  const retry = actions[0]?.id === "refresh-models" ? actions[0] : undefined;
  const refused = catalog?.status === "ready" && profile.reportedSignedOut === true;
  const methods = placement?.setupMethods ?? [];
  const connected = (catalog?.connections ?? []).filter(({ status }) => status === "connected");
  // A backend of this engine that is signed out on its own, such as one of fx's.
  const signedOut = (
    catalog && "subProviders" in catalog ? (catalog.subProviders ?? []) : []
  ).filter(({ unavailableReason }) => unavailableReason !== undefined);
  const shares =
    profile.stateKind === "ambient" && !row.server ? `Shared with the ${engineName} CLI` : null;
  return (
    <section aria-labelledby="ai-detail-connection" className="ai-detail__section">
      <header className="ai-detail__section-head">
        <h3 id="ai-detail-connection">Connection</h3>
        {actions.some(({ id }) => id === "add-connection") ? (
          <button
            className="btn btn--ghost btn--small"
            disabled={busy}
            onClick={() => onSignIn()}
            type="button"
          >
            Add connection
          </button>
        ) : null}
      </header>
      {signIn ? (
        <div className="ai-sign-in">
          <p>
            {refused
              ? `${engineName} refused the last sign-in.`
              : `Sign in to use ${engineName} here.`}
          </p>
          <div className="ai-sign-in__ways">
            <button
              className="btn btn--primary"
              disabled={busy}
              onClick={() => onSignIn()}
              type="button"
            >
              {refused ? "Re-authenticate" : "Sign in"}
            </button>
            {methods.length > 1
              ? methods.map((method) => (
                  <button
                    className="settings-engine__chip"
                    disabled={busy}
                    key={method.methodId}
                    onClick={() => onSignIn(method.methodId)}
                    type="button"
                  >
                    {method.label}
                  </button>
                ))
              : null}
          </div>
        </div>
      ) : row.status ? (
        <div className="ai-connection">
          <p className={row.status.tone === "bad" ? "ai-connection__bad" : undefined}>
            {row.status.detail}
          </p>
          {retry ? (
            <button className="btn btn--small" disabled={busy} onClick={onRefresh} type="button">
              {refreshing ? "Checking…" : retry.label}
            </button>
          ) : null}
        </div>
      ) : connected.length === 0 ? (
        <div className="ai-connection">
          <p>{row.line ?? shares ?? source?.label ?? "Ready"}</p>
        </div>
      ) : null}
      {signIn || (row.status && row.status.label !== "Needs setup")
        ? null
        : connected.map((connection) => (
            <div className="ai-connection" key={connection.connectionSlot}>
              <div className="ai-connection__who">
                <ConnectionFacts
                  facts={
                    row.server
                      ? [row.line]
                      : [
                          connection.accountLabel,
                          source?.kind === "first-party" || source === null ? null : source.label,
                          connection.billingLabel ??
                            (connection.authKind ? authKindLabel(connection.authKind) : null),
                          shares,
                        ]
                  }
                  fallback={connection.label}
                />
                {source?.quota === "windows" ? <UsageWindows connection={connection} /> : null}
              </div>
              {connection.logoutSupported && actions.some(({ id }) => id === "sign-out") ? (
                <button
                  className="btn btn--ghost btn--small"
                  disabled={busy || confirming !== null}
                  onClick={() => onSignOut(connection.connectionSlot)}
                  type="button"
                >
                  Sign out
                </button>
              ) : null}
            </div>
          ))}
      {confirming}
      {signedOut.length > 0 ? (
        <ul className="ai-backends">
          {signedOut.map((backend) => {
            const method = methods.find(({ methodId }) => methodId === backend.setupMethodId);
            return (
              <li key={backend.id}>
                <span>
                  <strong>{backend.label}</strong> {backend.unavailableReason}
                </span>
                {method && placement?.harnessAuthenticationAllowed ? (
                  <button
                    aria-label={`Sign in to ${backend.label}`}
                    className="btn btn--small"
                    disabled={busy}
                    onClick={() => onSignIn(method.methodId)}
                    type="button"
                  >
                    Sign in
                  </button>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}

function ConnectionFacts({
  facts,
  fallback,
}: {
  readonly facts: readonly (string | null | undefined)[];
  readonly fallback: string;
}) {
  const [first = fallback, ...rest] = [...new Set(facts.filter(Boolean))] as string[];
  return (
    <p>
      <strong>{first}</strong>
      {rest.length > 0 ? <span>{rest.join(" · ")}</span> : null}
    </p>
  );
}

/** Every limit the account's plan reported that has not reset since: how full, and until when. */
function UsageWindows({ connection }: { readonly connection: HarnessObservedConnection }) {
  const usage = currentConnectionUsage(connection);
  if (!usage) return null;
  if (usage.windows.length === 0)
    return usage.limitReached ? <p className="ai-usage__out">Limit reached</p> : null;
  return (
    <dl className="ai-usage">
      {usage.windows.map((window, index) => {
        const percent = Math.round(window.usedPercent);
        const tone = percent >= 95 ? " usage-meter--out" : percent >= 75 ? " usage-meter--low" : "";
        const resets = describeConnectionReset({
          ...connection,
          usage: { ...connection.usage!, windows: [window] },
        });
        return (
          <div key={`${window.label}:${index}`}>
            <dt>{window.label}</dt>
            <dd>
              <span aria-hidden className={`usage-meter${tone}`}>
                <span className="usage-meter__fill" style={{ width: `${percent}%` }} />
              </span>
              <span>
                {percent}% used{resets ? ` · resets ${resets}` : null}
              </span>
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

/** Which newer models wait on a newer engine, in one sentence. */
function updateRequiredWords(
  engineName: string,
  models: Extract<HarnessCatalog, { status: "ready" }>["updateRequiredModels"],
): string {
  const [first] = models;
  if (models.length === 1 && first)
    return `${first.displayName} needs ${engineName} ${first.minVersion} or later.`;
  return `${models.map((model) => model.displayName).join(", ")} need a newer ${engineName}.`;
}

/** The engine's lab mark; a terminal for an engine no lab is named for, and a server for one. */
function EngineMark({
  driverKind,
  server = false,
}: {
  readonly driverKind?: string;
  readonly server?: boolean;
}) {
  const providerId = driverKind && !server ? engineProviderId(driverKind) : null;
  return (
    <span aria-hidden className="ai-mark">
      {providerId !== null ? (
        <ProviderLogo providerId={providerId} />
      ) : (
        <Icon name={server ? "server" : "terminal"} />
      )}
    </span>
  );
}

/** The version this computer runs, the one step to change it, and whether that happens by itself. */
function EngineInstallation({
  automatic,
  busy,
  onStep,
  status,
}: {
  readonly automatic: ReactNode;
  readonly busy: boolean;
  readonly onStep: (kind: "install" | "update") => void;
  readonly status: EngineStatus;
}) {
  const [manualOpen, setManualOpen] = useState(false);
  const { action, label, manual, version } = status;
  if (label === null && version === null && action === null && manual === null) return null;
  return (
    <section
      aria-labelledby="ai-detail-installation"
      className="ai-detail__section ai-installation"
    >
      <header className="ai-detail__section-head">
        <h3 id="ai-detail-installation">Installation</h3>
      </header>
      <EngineStatusLine
        busy={busy}
        manualId="ai-installation-manual"
        manualOpen={manualOpen}
        onManual={() => setManualOpen((open) => !open)}
        onStep={onStep}
        status={status}
      />
      <EngineNotes manualId="ai-installation-manual" manualOpen={manualOpen} status={status} />
      {automatic}
    </section>
  );
}

/**
 * The engine's state, its one version and at most one step, on one line. The
 * step is a small chip: warm when something new is waiting or a step failed,
 * plain when it is only an offer.
 */
function EngineStatusLine({
  busy,
  manualId,
  manualOpen,
  onManual,
  onStep,
  status,
}: {
  readonly busy: boolean;
  readonly manualId: string;
  readonly manualOpen: boolean;
  readonly onManual: () => void;
  readonly onStep: (kind: "install" | "update") => void;
  readonly status: EngineStatus;
}) {
  const { action, label, manual, version } = status;
  if (label === null && version === null && action === null && manual === null) return null;
  return (
    <div className="settings-engine__status">
      {status.working ? (
        <span aria-hidden className="spinner spinner--tiny" />
      ) : (
        <span aria-hidden className={`settings-engine__dot settings-engine__dot--${status.tone}`} />
      )}
      <span className="settings-engine__state" role="status">
        {label !== null ? (
          <span className={`settings-engine__label settings-engine__label--${status.tone}`}>
            {label}
          </span>
        ) : null}
        {/* Read aloud as words; the row's own gap spaces them on screen. */}
        {label !== null && version ? " " : null}
        {version ? (
          <span className="settings-engine__version" title={status.fullVersion ?? undefined}>
            {label === null ? <span className="visually-hidden">Version </span> : null}
            {version.current}
            {version.next !== null ? (
              <>
                <span aria-hidden> → </span>
                <span className="visually-hidden"> to </span>
                {version.next}
              </>
            ) : null}
          </span>
        ) : null}
      </span>
      {action ? (
        <button
          aria-label={action.accessibleLabel}
          className={`settings-engine__chip${action.prominent ? " settings-engine__chip--accent" : ""}`}
          disabled={busy}
          onClick={() => onStep(action.kind)}
          type="button"
        >
          {action.label}
        </button>
      ) : null}
      {manual && !manual.open ? (
        <button
          aria-controls={manualId}
          aria-expanded={manualOpen}
          className="settings-engine__chip"
          onClick={onManual}
          type="button"
        >
          {manual.label}
        </button>
      ) : null}
    </div>
  );
}

/** Why a step failed, how to do it by hand, and why updating matters for the models. */
function EngineNotes({
  manualId,
  manualOpen,
  status,
}: {
  readonly manualId: string;
  readonly manualOpen: boolean;
  readonly status: EngineStatus;
}) {
  const { detail, manual, modelHint } = status;
  if (detail === null && manual === null && modelHint === null) return null;
  const manualShown = manual !== null && (manual.open || manualOpen);
  if (detail === null && modelHint === null && !manualShown)
    return manual ? <div hidden id={manualId} /> : null;
  return (
    <div className="settings-engine__notes">
      {detail !== null ? (
        <p
          className={`settings-engine__detail${status.tone === "bad" ? " settings-engine__detail--bad" : ""}`}
        >
          {status.tone === "bad" ? <Icon name="alert-circle" /> : null}
          <span>{detail}</span>
        </p>
      ) : null}
      {manual ? (
        <div hidden={!manualShown} id={manualId}>
          <ManualStep manual={manual} />
        </div>
      ) : null}
      {modelHint !== null ? <p className="settings-engine__hint">{modelHint}</p> : null}
    </div>
  );
}

/** A command to copy and run, or the page that explains the install. */
function ManualStep({ manual }: { readonly manual: EngineManualStep }) {
  if (manual.command !== null)
    return (
      <CopyBlock className="settings-engine__command" label={manual.lead} value={manual.command} />
    );
  return (
    <p className="settings-engine__detail">
      <span>{manual.lead}</span>
      {manual.url !== null ? (
        <ExternalLink className="settings-link" href={manual.url}>
          Open the install guide
        </ExternalLink>
      ) : null}
    </p>
  );
}

/**
 * The computer's one automatic-updates switch, which covers every engine
 * Opensteer can keep current by itself and names them.
 */
function AutomaticUpdatesSetting({
  busy,
  onChange,
  view,
}: {
  readonly busy: boolean;
  readonly onChange: (enabled: boolean) => void;
  readonly view: AutomaticUpdatesView;
}) {
  return (
    <div className="ai-updates">
      <div>
        <span>{view.title}</span>
        <p id="ai-updates-detail">{view.description}</p>
      </div>
      <label className="settings-switch-target">
        <input
          aria-describedby="ai-updates-detail"
          aria-disabled={busy || undefined}
          aria-label={view.title}
          checked={view.enabled}
          className="switch"
          disabled={!view.changeable}
          onChange={(event) => {
            if (!busy) onChange(event.currentTarget.checked);
          }}
          role="switch"
          type="checkbox"
        />
      </label>
    </div>
  );
}

function AccountMenu({
  disabled,
  items,
  label,
  onSelect,
}: {
  readonly disabled: boolean;
  readonly items: readonly AiEngineAction[];
  readonly label: string;
  readonly onSelect: (action: AiEngineAction) => void;
}) {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  if (items.length === 0) return null;
  return (
    <>
      <button
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={label}
        className="icon-btn"
        disabled={disabled}
        onClick={() => setOpen((value) => !value)}
        ref={anchorRef}
        type="button"
      >
        <Icon name="more" />
      </button>
      {open && anchorRef.current ? (
        <Popover
          anchor={anchorRef.current}
          className="settings-row-menu"
          label={label}
          onClose={() => setOpen(false)}
        >
          {items.map((item) => (
            <button
              className={`picker__row${item.danger ? " picker__row--danger" : ""}`}
              key={item.id}
              onClick={() => {
                setOpen(false);
                onSelect(item);
              }}
              role="menuitem"
              type="button"
            >
              <span className="picker__label-stack">
                <span className="picker__label">{item.label}</span>
              </span>
            </button>
          ))}
        </Popover>
      ) : null}
    </>
  );
}

/**
 * What follows creating an account once its first catalog lands. Only an
 * account that asks for a sign-in gets one: a server that cannot be reached
 * is an error the account row explains and retries, because signing in again
 * cannot start it. A server that answered with models waiting on a context
 * size goes on to its models, which is where that is typed.
 */
export function createdHarnessSignInAction(
  placement: ThreadPlacementOption | undefined,
  authenticationOpenable: boolean,
  catalogStatus?: HarnessCatalog["status"],
  needsContextWindow = false,
): "authenticate" | "complete" | "error" | "models" | "wait" {
  if (catalogStatus === "error" || catalogStatus === "unavailable") return "error";
  if (catalogStatus === "ready" && needsContextWindow) return "models";
  if (
    !placement ||
    placement.availability === "runtime-check" ||
    placement.availability === "preparing"
  )
    return "wait";
  if (placement.available) return "complete";
  return placement.availability === "authentication-required" &&
    placement.setupAvailable &&
    placement.harnessAuthenticationAllowed &&
    authenticationOpenable
    ? "authenticate"
    : "error";
}
