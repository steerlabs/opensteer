import { useDefaultModel, useModelAccess, useUnreadableResources } from "@opensteer/client/react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router";
import {
  emptyExecutionPreferences,
  harnessDriverLabel,
  type ExecutionPreferences,
  type HarnessAccentColor,
} from "@opensteer/core";
import type {
  AutomaticModelsView,
  CompanyState,
  HostApiCommandInput,
  MachineSummary,
  McpServer,
} from "@opensteer/protocol";
import {
  companyRefuses,
  fromCompany,
  accountAppearanceRequest,
  accountCreateRequest,
  accountRefreshRequest,
  accountSource,
  aiComputers,
  aiEngineAccountRow,
  aiEngineActions,
  automaticUpdatesRequest,
  automaticUpdatesView,
  backgroundModelRows,
  backgroundModelsFileError,
  backgroundModelsTitle,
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
  isDefaultAccount,
  signInExpired,
  waitsForSignIn,
  type AutomaticUpdatesView,
  type EngineGroup,
  type HarnessAuthenticationRun,
  type EnvironmentSummary,
  type HarnessSummary,
  type HostClient,
  type ThreadPlacementOption,
} from "@opensteer/client/host";
import { outcomeWords, runAction } from "../../use-action.js";
import type { AddHarnessAccount } from "../../account-sign-in-dialog.js";
import { useShell, type HarnessSignInOptions } from "../../app-shell.js";
import { useHereId } from "../../computers/here.js";
import { Icon } from "../../icon.js";
import { Popover } from "../../popover.js";
import { usePopUps } from "../../pop-up.js";
import {
  SectionHeader,
  SettingsError,
  SettingsGroup,
  SettingsRow,
  SettingsSelect,
  SettingsUnreadable,
} from "../primitives.js";
import { useSettingsRead } from "../use-settings-read.js";
import { AccentDot } from "./accent-color-picker.js";
import { AddButton } from "../../add-button.js";
import { AddAccountDialog } from "./add-account-dialog.js";
import {
  AccountDetail,
  authKindLabel,
  EngineDetail,
  type DescribedAccount,
  type PendingAccountChange,
} from "./ai-account-detail.js";
import { ComputerSwitcher } from "./ai-computer-switcher.js";
import { EngineStepSummary, StatusWord, type StatusWords } from "./ai-engine-version.js";
import { CloudAiAway } from "./cloud-ai-away.js";
import { AiRow, EngineMark } from "./ai-row.js";
import { UsageSummary } from "./ai-usage.js";
import { ModelSettingsDialog } from "./model-settings-dialog.js";
import {
  AddModelServerDialog,
  FoundServers,
  useModelServers,
  type ModelServerConnection,
} from "./model-servers-card.js";
import { Notice } from "../../notice.js";

type HarnessCatalog = EnvironmentSummary["harnessCatalogs"][number];

const accountKinds = ["environment", "harness", "harness-catalog"] as const;

/** Settings → AI. `children` follow its own parts, and go with them while one account is open. */
export function AiEnginesSection({ children = null }: { readonly children?: ReactNode }) {
  const {
    addHarnessAccount,
    hostClient,
    openHarnessAuthentication,
    placements,
    snapshot,
    startingEnvironmentIds,
  } = useShell();
  const popUps = usePopUps();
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
        {children}
      </>
    );
  return (
    <AiEngineSettings
      background={
        hostClient.automaticModelsAvailable?.()
          ? { error: background.error !== null, view: background.data }
          : null
      }
      client={hostClient}
      company={snapshot.company ?? null}
      environments={snapshot.environments}
      footer={children}
      harnesses={snapshot.harnesses}
      header={
        <>
          <SectionHeader title="AI" />
          {accountsRead.unreadable ? (
            <SettingsUnreadable held label="your AI accounts" onRetry={accountsRead.retry} />
          ) : null}
        </>
      }
      hereId={hereId}
      inventoryLoaded={accountKinds.every((kind) => snapshot.loadedResources.includes(kind))}
      machines={snapshot.machines}
      onAddAccount={addHarnessAccount}
      onAuthenticate={openHarnessAuthentication}
      onError={(message) => popUps.failed(message)}
      placements={placements}
      preferences={snapshot.executionPreferences}
      startingEnvironmentIds={startingEnvironmentIds}
      updatesAvailable={snapshot.harnessUpdateAvailable === true}
    >
      <DefaultModelSettings client={hostClient} />
      <ModelAccessSettings client={hostClient} />
    </AiEngineSettings>
  );
}

export function DefaultModelSettings({ client }: { readonly client: HostClient }) {
  const setting = useDefaultModel(client);
  if (!setting) return null;
  return (
    <SettingsGroup heading={null} headingId="default-model" note={setting.note}>
      <SettingsRow
        title={setting.title}
        action={
          <SettingsSelect
            disabled={setting.saving}
            label={setting.title}
            onChange={setting.choose}
            options={setting.choices}
            value={setting.value}
          />
        }
      />
      <SettingsError message={setting.error} />
    </SettingsGroup>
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

/** The row a step was taken on, and its engine should that row move. */
interface FollowedStep {
  readonly driverKind: string;
  readonly rowId: string;
}

const accountRowId = (harnessInstanceId: string) => `ai-row-${harnessInstanceId}`;
const engineRowId = (driverKind: string) => `ai-engine-${driverKind}`;

/** One account, or one engine that has none, open on a page of its own. */
type Opened = { readonly account: string } | { readonly engine: string };

const openedRowId = (opened: Opened) =>
  "account" in opened ? accountRowId(opened.account) : engineRowId(opened.engine);

/**
 * What the page shows is in its address, so the browser's own Back closes an account as the
 * page's does. An answer that lands after the person left Settings never brings them back.
 */
function useOpened() {
  const [search, setSearch] = useSearchParams();
  const navigate = useNavigate();
  const fromList = (useLocation().state as { fromAiList?: boolean } | null)?.fromAiList === true;
  const account = search.get("account");
  const engine = search.get("engine");
  const locationId = search.get("location");
  // The account open now, or undefined once the page is gone.
  const current = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    current.current = account;
    return () => {
      current.current = undefined;
    };
  }, [account]);
  const addressed = (next: Opened | null, environmentId?: string | null) => {
    const params = new URLSearchParams(search);
    params.delete("account");
    params.delete("engine");
    if (environmentId) params.set("location", environmentId);
    for (const [key, value] of Object.entries(next ?? {})) params.set(key, value);
    return params;
  };
  const close = (environmentId?: string | null) => {
    if (fromList) void navigate(-1);
    else setSearch(addressed(null, environmentId), { replace: true });
  };
  return {
    clearInvalid: (environmentId?: string | null) => {
      setSearch(addressed(null, environmentId), { replace: true });
    },
    close,
    /** Once an account is removed, its page goes too, if it is still the one open. */
    closeAccount: (id: string, environmentId?: string | null) => {
      if (current.current === id) close(environmentId);
    },
    locationId,
    open: (next: Opened, environmentId?: string | null) => {
      if (current.current !== undefined)
        setSearch(addressed(next, environmentId), { state: { fromAiList: true } });
    },
    opened: account !== null ? { account } : engine !== null ? { engine } : null,
    selectLocation: (id: string) => {
      setSearch(addressed(null, id), { replace: true });
    },
  };
}

export function AiEngineSettings({
  background = null,
  children = null,
  client,
  company = null,
  environments,
  footer = null,
  harnesses,
  header = null,
  hereId = null,
  inventoryLoaded = true,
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
  /** The company this Opensteer works for: whose accounts are named, and what it rules out. */
  readonly company?: CompanyState | null;
  readonly environments: readonly EnvironmentSummary[];
  /** Under everything else on the list. */
  readonly footer?: ReactNode;
  readonly harnesses: readonly HarnessSummary[];
  /** The list's own title; an open account has its own. */
  readonly header?: ReactNode;
  /** The computer this window is on; null in a browser, which can't say. */
  readonly hereId?: string | null;
  /** Whether environments, accounts and catalogs have finished their first read. */
  readonly inventoryLoaded?: boolean;
  readonly machines?: readonly MachineSummary[];
  readonly onAddAccount: ((input: AddHarnessAccount) => void) | null;
  readonly onAuthenticate:
    ((placement: ThreadPlacementOption, options?: HarnessSignInOptions) => void) | null;
  readonly onError: (message: string) => void;
  readonly placements: readonly ThreadPlacementOption[];
  /** The person's favorite and hidden models. */
  readonly preferences?: ExecutionPreferences;
  readonly startingEnvironmentIds?: ReadonlySet<string> | undefined;
  readonly updatesAvailable?: boolean;
}) {
  // The address carries the chosen computer and any open detail page so reloads,
  // shared links and Back stay on the same computer. With none in the address,
  // the page follows the main computer, however late or in whatever order computers load.
  const { clearInvalid, close, closeAccount, locationId, open, opened, selectLocation } =
    useOpened();
  const openedAccount =
    opened && "account" in opened ? harnesses.find(({ id }) => id === opened.account) : undefined;
  const computers = aiComputers({
    environments,
    hereId,
    machines,
    // An account's own address says which computer it is on.
    requestedEnvironmentId: openedAccount?.environmentId ?? locationId,
  });
  const environment = computers.selected?.environment ?? null;
  const environmentId = environment?.id ?? null;
  const computerName = computers.selected?.name ?? "";
  // Accounts settings.json keeps out of background work.
  const notUsedForBackground: readonly string[] = background?.view?.excludedAccounts ?? [];
  const [shownEnvironmentId, setShownEnvironmentId] = useState<string | null>(environmentId);
  const [refreshing, setRefreshing] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  // The engine whose "Add account" needs a choice or a field before it can
  // create anything; null while no dialog is open.
  const [adding, setAdding] = useState<{
    readonly continued: boolean;
    readonly engine: EngineGroup;
  } | null>(null);
  const [addingServer, setAddingServer] = useState(false);
  // The server account whose models' limits are open for editing.
  const [configuringModels, setConfiguringModels] = useState<string | null>(null);
  // A server found or typed in connects in the background. Its first catalog
  // says whether it wants a key, its models, or nothing more.
  const [signInAfterCreate, setSignInAfterCreate] = useState<HarnessSummary | null>(null);
  // A new server handed to its sign-in, whose models open next if none can run.
  const [modelsAfterSignIn, setModelsAfterSignIn] = useState<string | null>(null);
  // Computer-specific dialogs and pending continuations must close whenever another
  // computer takes over (including via ?location= navigation or Back/Forward).
  if (shownEnvironmentId !== environmentId) {
    setShownEnvironmentId(environmentId);
    setAdding(null);
    setAddingServer(false);
    setConfiguringModels(null);
    setSignInAfterCreate(null);
    setModelsAfterSignIn(null);
  }
  const activeEnvironmentId = useRef<string | null>(environmentId);
  const navigationGeneration = useRef(0);
  const previousNavigationKey = useRef<string | null>(null);
  const navigationKey = `${environmentId ?? ""}:${
    opened ? ("account" in opened ? `a:${opened.account}` : `e:${opened.engine}`) : ""
  }`;
  if (previousNavigationKey.current !== navigationKey) {
    if (previousNavigationKey.current !== null) navigationGeneration.current += 1;
    previousNavigationKey.current = navigationKey;
  }
  activeEnvironmentId.current = environmentId;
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
  // The company takes no accounts of the person's own: said where they are added.
  const addRefused = companyRefuses(company, "accounts");
  const servers = useModelServers(client, environment, serverProfiles, addRefused);
  const engines = environment
    ? engineGroups(
        environment,
        profiles.filter((profile) => !serverProfiles.includes(profile)),
        addRefused,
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
    const targetEnvironmentId = environment.id;
    const generation = navigationGeneration.current;
    onAddAccount({
      continued,
      onAdded: (account) => {
        if (
          navigationGeneration.current === generation &&
          activeEnvironmentId.current === targetEnvironmentId
        ) {
          open({ account }, targetEnvironmentId);
        }
      },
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
    const targetEnvironmentId = environment.id;
    const generation = navigationGeneration.current;
    // The key stands for one exact request — engine, source and fields — so
    // a retry lands on the account the first attempt created and a different
    // choice is never mistaken for a replay of it.
    const attempt = `${environment.id}:${engine.driverKind}:${choice.source.sourceId}:${JSON.stringify(choice.fields)}`;
    const request =
      createAttempts.current.get(attempt) ?? createRequest(environment, engine, choice);
    createAttempts.current.set(attempt, request);
    run(options.pendingKey, async () => {
      const result = await client.dispatch(request);
      if (result.type !== "harness.create") {
        throw new Error("AI engine create command mismatch.");
      }
      createAttempts.current.delete(attempt);
      if (
        navigationGeneration.current !== generation ||
        activeEnvironmentId.current !== targetEnvironmentId
      ) {
        return;
      }
      setSignInAfterCreate(result.harness);
      open({ account: result.harness.id }, targetEnvironmentId);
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

  const signOut = (profile: HarnessSummary, connectionSlot: string, onDone: () => void) =>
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
      onDone,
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

  // A step's button goes away once it starts, and an installed engine's row may move to its
  // accounts. Focus waits on the row unless the person moved on.
  const followed = useRef<FollowedStep | null>(null);
  const followedRow = ({ driverKind, rowId }: FollowedStep) =>
    document.getElementById(rowId) ??
    document.querySelector<HTMLElement>(`[data-engine="${driverKind}"]`);
  useEffect(() => {
    if (!followed.current) return;
    const row = followedRow(followed.current);
    const active = document.activeElement;
    if (active !== null && active !== document.body) {
      if (active !== row) followed.current = null;
      return;
    }
    row?.focus({ preventScroll: true });
  });

  // Opening an account starts at the way back; closing it returns to its line in the list.
  const openedKey = opened ? openedRowId(opened) : null;
  const shownKey = useRef(openedKey);
  useEffect(() => {
    const left = shownKey.current;
    if (left === openedKey) return;
    shownKey.current = openedKey;
    followed.current = null;
    document
      .getElementById(openedKey === null && left !== null ? left : "ai-back")
      ?.focus({ preventScroll: openedKey !== null });
  }, [openedKey]);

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
      () => closeAccount(profile.id, profile.environmentId),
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

  const rename = (profile: HarnessSummary, name: string, onDone: () => void) => {
    const next = name.trim();
    if (!next || pending !== null) return;
    if (next === profile.name) {
      onDone();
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
      onDone,
    );
  };

  const opensAccount = openedAccount !== undefined && profiles.includes(openedAccount);
  const openedEngine =
    opened && "engine" in opened
      ? engines.find(
          ({ driverKind, profiles }) => driverKind === opened.engine && profiles.length === 0,
        )
      : undefined;
  const awaitingCreatedAccount =
    opened !== null && "account" in opened && signInAfterCreate?.id === opened.account;
  const invalidOpen =
    inventoryLoaded &&
    opened !== null &&
    environment !== null &&
    !opensAccount &&
    openedEngine === undefined &&
    pending === null &&
    !awaitingCreatedAccount;
  useEffect(() => {
    if (invalidOpen) clearInvalid();
  }, [clearInvalid, invalidOpen]);

  const backgroundModels = background ? (
    <BackgroundModelsGroup {...background} note={computers.backgroundNote} />
  ) : null;

  if (!environment) {
    return (
      <>
        {header}
        <div className="card">
          <p className="card__empty">No computer is attached to this Opensteer yet.</p>
        </div>
        {children}
        {backgroundModels}
        {footer}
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
  const stepEngine = (engine: EngineGroup, kind: "install" | "update", rowId: string) => {
    followed.current = { driverKind: engine.driverKind, rowId };
    followedRow(followed.current)?.focus({ preventScroll: true });
    if (kind === "install") installEngine(engine);
    else updateEngine(engine);
  };

  const connectingServer = pending?.startsWith("connect:")
    ? pending.slice("connect:".length)
    : null;

  // Open over the list and over an account alike.
  const dialogs = (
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
      {addingServer ? (
        <AddModelServerDialog
          busy={connectingServer !== null}
          client={client}
          computerName={computerName}
          environment={environment}
          onClose={() => setAddingServer(false)}
          onConnect={(connection) =>
            connectModelServer(connection, () => {
              setAddingServer(false);
              servers.lookAgain();
            })
          }
        />
      ) : null}
      {signInAfterCreate ? (
        <Notice live>
          <span>Connecting {signInAfterCreate.name}…</span>{" "}
          <button
            className="btn btn--ghost btn--small"
            onClick={() => setSignInAfterCreate(null)}
            type="button"
          >
            Hide
          </button>
        </Notice>
      ) : null}
    </>
  );

  const enginesByKind = new Map(engines.map((engine) => [engine.driverKind, engine]));
  const catalogsById = new Map<string, HarnessCatalog>(
    environment.harnessCatalogs.map((catalog) => [catalog.harnessInstanceId, catalog]),
  );
  const placementsById = new Map<string, ThreadPlacementOption>(
    placements
      .filter((candidate) => candidate.environmentId === environment.id)
      .map((candidate) => [candidate.harnessInstanceId, candidate]),
  );

  /** Everything one account's line and page say, worked out once. */
  const describe = (profile: HarnessSummary): DescribedAccount => {
    const engine = enginesByKind.get(profile.driverKind);
    const catalog = catalogsById.get(profile.id);
    const source = accountSource(environment, profile);
    const engineName = harnessDriverLabel(profile.driverKind);
    const placement = placementsById.get(profile.id);
    const { menu, primary } = aiEngineActions({
      catalog,
      environment,
      profile,
      setupOpenable: placement?.setupAvailable === true && onAuthenticate !== null,
      source,
    });
    const row = aiEngineAccountRow({
      catalog,
      engineName,
      environment,
      profile,
      source,
      unavailableReason: engine?.unavailableReason ?? null,
    });
    const { connection } = row;
    const facts = row.server
      ? ["Model server", row.status ? null : row.line]
      : [
          connection?.accountLabel,
          source === null || source.kind === "first-party" ? null : source.label,
          connection?.billingLabel ??
            (connection?.authKind ? authKindLabel(connection.authKind) : null),
          row.before,
        ];
    return {
      actions: primary ? [primary, ...menu] : menu,
      catalog,
      engine: row.server ? undefined : engine,
      engineName,
      // Its name and its engine are already said beside these.
      facts: [...new Set(facts)].filter(
        (fact): fact is string => !!fact && fact !== row.name && fact !== engineName,
      ),
      given: fromCompany(company, profile),
      metered: source?.quota === "windows",
      placement,
      primary,
      profile,
      row,
    };
  };
  const signIn = ({ placement }: DescribedAccount, methodId?: string) => {
    if (placement && onAuthenticate) onAuthenticate(placement, ...(methodId ? [{ methodId }] : []));
  };
  const signInToMcpServer = ({ placement }: DescribedAccount) =>
    placement && onAuthenticate
      ? (mcpServer: McpServer, onDone: () => void) =>
          onAuthenticate(placement, { mcpServer, onDone })
      : null;
  const backgroundNotes = ({ profile }: DescribedAccount) =>
    notUsedForBackground.includes(profile.id) ? [notUsedForBackgroundWork] : [];

  const addable = engines.filter((engine) => engine.addable);
  const busy = pending !== null;

  if (opensAccount) {
    const account = describe(openedAccount);
    const { engine } = account;
    const rowId = accountRowId(openedAccount.id);
    const [change, changing] = pending?.split(":") ?? [];
    return (
      <>
        {dialogs}
        <AccountDetail
          account={account}
          busy={busy}
          client={client}
          computerName={computerName}
          environment={environment}
          id={rowId}
          key={openedAccount.id}
          notes={backgroundNotes(account)}
          onBack={() => close(environment.id)}
          onConfigureModels={() => setConfiguringModels(openedAccount.id)}
          onError={onError}
          onMakeDefault={() => makeDefault(openedAccount)}
          onRecolor={(color) => recolor(openedAccount, color)}
          onRefresh={() => run(`refresh:${openedAccount.id}`, () => refreshCatalog(openedAccount))}
          onRemove={() => remove(openedAccount)}
          onRename={(name, onDone) => rename(openedAccount, name, onDone)}
          onSignIn={(methodId) => signIn(account, methodId)}
          onSignInToMcpServer={signInToMcpServer(account)}
          onSignOut={(slot, onDone) => signOut(openedAccount, slot, onDone)}
          onStep={(kind) => (engine ? stepEngine(engine, kind, rowId) : undefined)}
          onToggleEnabled={() => toggleEnabled(openedAccount)}
          pending={changing === openedAccount.id ? (change as PendingAccountChange) : null}
          preferences={preferences}
          status={engine ? statusOf(engine) : null}
        />
      </>
    );
  }
  if (openedEngine) {
    const rowId = engineRowId(openedEngine.driverKind);
    const status = statusOf(openedEngine);
    return (
      <>
        {dialogs}
        <EngineDetail
          busy={busy}
          computerName={computerName}
          engine={openedEngine}
          id={rowId}
          installed={engineInstalled(openedEngine)}
          key={openedEngine.driverKind}
          onAdd={
            openedEngine.addable && !addDisabled && !status.working
              ? () => addAccount(openedEngine)
              : null
          }
          onBack={() => close(environment.id)}
          onStep={(kind) => stepEngine(openedEngine, kind, rowId)}
          status={status}
        />
      </>
    );
  }

  const accounts = profiles.map(describe);
  const accountsByProfile = new Map(accounts.map((account) => [account.profile, account]));
  const waits = ({ catalog, profile }: DescribedAccount) => waitsForSignIn(profile, catalog);
  /** One engine's accounts in one of the page's lists, in the engine's own order. */
  const groupsOf = (waiting: boolean) =>
    engines.flatMap((engine) => {
      const listed = engine.profiles
        .map((profile) => accountsByProfile.get(profile)!)
        .filter((account) => waits(account) === waiting);
      return listed.length > 0 ? [{ accounts: listed, engine }] : [];
    });
  const serverAccounts = accounts.filter(({ row }) => row.server);
  const connectedGroups = groupsOf(false);
  const waitingGroups = groupsOf(true);
  const connectedServers = serverAccounts.filter((account) => !waits(account));
  const waitingServers = serverAccounts.filter(waits);
  // An engine with no account waits for one, which the Home may refuse whichever it is.
  const useful = (engine: EngineGroup) => addRefused === null || engine.profiles.length > 0;
  const unused = installed.filter((engine) => engine.profiles.length === 0 && useful(engine));
  const available = installable.filter(useful);
  const connectedKinds = new Set(connectedGroups.map(({ engine }) => engine.driverKind));

  /** What an engine waits on, said once however many lines it has. */
  const engineStep = (engine: EngineGroup, rowId: string, versioned = false) => (
    <EngineStepSummary
      busy={busy}
      onStep={(kind) => stepEngine(engine, kind, rowId)}
      status={statusOf(engine)}
      versioned={versioned}
    />
  );

  /**
   * An account's line: who it is, and the one thing worth knowing or doing about it. Alone, it is
   * its engine's line too; among others it stands under the engine, told apart by its color.
   */
  const accountRow = (account: DescribedAccount, alone: boolean, step: EngineGroup | null) => {
    const { engine, engineName, facts, metered, primary, profile, row } = account;
    const rowId = accountRowId(profile.id);
    const title = alone && !row.server ? engineName : row.name;
    const expired = signInExpired(profile, account.catalog) && profile.enabled;
    const status = step ? statusOf(step) : null;
    // Installing or updating the engine is what this account waits on, and the line offers it.
    const stepAnswers =
      status?.action?.kind === "install" ||
      (status?.action != null && row.status?.label === "Update available");
    const several = (engine?.profiles.length ?? 0) > 1;
    const sub = [
      account.given,
      expired ? "Sign-in expired" : null,
      row.name === title || row.name === engineName ? null : row.name,
      ...facts,
      ...backgroundNotes(account),
      waits(account) && !row.before ? "Not signed in" : null,
    ].filter((fact) => fact !== null);
    return (
      <AiRow
        engine={step?.driverKind}
        id={rowId}
        key={profile.id}
        mark={
          alone ? (
            <EngineMark driverKind={profile.driverKind} server={row.server} size="tile" />
          ) : (
            <AccentDot color={profile.accentColor ?? null} />
          )
        }
        onOpen={() => open({ account: profile.id }, environment.id)}
        pills={
          several && isDefaultAccount(profile) ? <span className="ai-pill">Default</span> : null
        }
        sub={sub.join(" · ")}
        title={title}
        warn={expired}
      >
        {primary?.id === "sign-in" || primary?.id === "models" ? (
          <button
            aria-label={`${primary.label}: ${engineName}, ${row.name}`}
            className={`btn btn--small${expired ? " ai-attend" : ""}`}
            disabled={busy}
            onClick={() =>
              primary.id === "sign-in" ? signIn(account) : setConfiguringModels(profile.id)
            }
            type="button"
          >
            {primary.label}
          </button>
        ) : row.status ? (
          stepAnswers || !environment.connected ? null : (
            <StatusWord {...accountStatusWord(row.status)} />
          )
        ) : metered && row.connection ? (
          <UsageSummary connection={row.connection} />
        ) : null}
        {step ? engineStep(step, rowId) : null}
      </AiRow>
    );
  };

  /** An engine's line, or its name over a line for each of its accounts here. */
  const engineGroup = (
    { accounts: listed, engine }: ReturnType<typeof groupsOf>[number],
    /** The first list an engine is in speaks for it. */
    speaks: boolean,
  ) => {
    const [only] = listed;
    if (listed.length === 1 && only) return accountRow(only, true, speaks ? engine : null);
    const rowId = engineRowId(engine.driverKind);
    return (
      <li className="ai-group" key={engine.driverKind}>
        <div className="ai-group__head">
          <EngineMark driverKind={engine.driverKind} size="tile" />
          {/* Where focus waits while a step runs: nothing to press, so no ring. */}
          <span
            className="ai-row__title"
            data-engine={speaks ? engine.driverKind : undefined}
            id={rowId}
            tabIndex={-1}
          >
            <span className="ai-row__name">{engine.engineName}</span>{" "}
            <span className="ai-group__count">{listed.length} accounts</span>
          </span>
          <span className="ai-row__end">{speaks ? engineStep(engine, rowId, true) : null}</span>
        </div>
        <ul
          aria-label={`${engine.engineName} accounts`}
          className={`ai-group__accounts${company ? " ai-group__accounts--company" : ""}`}
        >
          {listed.map((account) => accountRow(account, false, null))}
        </ul>
      </li>
    );
  };

  /** An engine with no account here: signed in to, or installed, from its own line. */
  const engineRow = (engine: EngineGroup) => {
    const status = statusOf(engine);
    const rowId = engineRowId(engine.driverKind);
    const here = engineInstalled(engine);
    return (
      <AiRow
        engine={engine.driverKind}
        id={rowId}
        key={engine.driverKind}
        mark={<EngineMark driverKind={engine.driverKind} size="tile" />}
        onOpen={() => open({ engine: engine.driverKind }, environment.id)}
        sub={here ? "Not signed in" : "Not installed"}
        title={engine.engineName}
      >
        {engineStep(engine, rowId)}
        {status.manual && !status.manual.open && !here ? (
          <button
            aria-label={`${status.manual.label}: ${engine.engineName}`}
            className="btn btn--small"
            onClick={() => open({ engine: engine.driverKind }, environment.id)}
            type="button"
          >
            {status.manual.label}
          </button>
        ) : null}
        {engine.addable ? (
          <button
            aria-label={`Sign in to ${engine.engineName}`}
            className="btn btn--small"
            disabled={addDisabled || status.working}
            onClick={() => addAccount(engine)}
            type="button"
          >
            Sign in
          </button>
        ) : null}
      </AiRow>
    );
  };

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
      {header}
      {dialogs}
      <div className="ai-bar">
        <ComputerSwitcher
          computers={computers.options}
          harnesses={harnesses}
          onSelect={selectLocation}
          selectedId={environment.id}
          starting={startingEnvironmentIds}
        />
        <div className="ai-bar__actions">
          {environment.harnessAuthenticationAllowed ? (
            <button
              aria-label={freshness ? `${freshness}. Refresh all` : "Refresh all"}
              className="btn btn--ghost btn--small"
              disabled={!environment.connected || refreshing !== null}
              onClick={() => refreshAll(environment.id)}
              title="Refresh all"
              type="button"
            >
              {refreshing === environment.id ? (
                <span aria-hidden className="spinner" />
              ) : (
                <Icon name="reload" />
              )}
              <span className="ai-bar__checked">{freshness ?? "Refresh all"}</span>
            </button>
          ) : freshness ? (
            <span className="ai-bar__checked">{freshness}</span>
          ) : null}
          <AddAccountMenu
            disabled={addDisabled}
            engines={addable.map((engine) => ({ engine, working: statusOf(engine).working }))}
            onEngine={addAccount}
            onServer={servers.manageable ? () => setAddingServer(true) : null}
            refused={addRefused !== null}
          />
        </div>
      </div>
      <CloudAiAway client={client} environment={environment} />
      {installed.length === 0 && serverProfiles.length === 0 && installable.length === 0 ? (
        <div className="card">
          <p className="card__empty">
            {environment.connected
              ? `${computerName} has no agents installed.`
              : `Reconnect ${computerName} to see its agents.`}
          </p>
        </div>
      ) : null}
      {connectedGroups.length > 0 || connectedServers.length > 0 ? (
        <AiList id="ai-connected" title="Connected">
          {connectedGroups.map((group) => engineGroup(group, true))}
          {connectedServers.map((account) => accountRow(account, true, null))}
        </AiList>
      ) : null}
      {waitingGroups.length > 0 || waitingServers.length > 0 || unused.length > 0 ? (
        <AiList id="ai-needs-sign-in" title="Needs sign-in">
          {waitingGroups.map((group) =>
            engineGroup(group, !connectedKinds.has(group.engine.driverKind)),
          )}
          {waitingServers.map((account) => accountRow(account, true, null))}
          {unused.map(engineRow)}
        </AiList>
      ) : null}
      {available.length > 0 || servers.found.length > 0 || servers.discovery.kind === "failed" ? (
        <AiList id="ai-available" title="Available">
          {available.map(engineRow)}
          <FoundServers
            connecting={connectingServer}
            disabled={addDisabled}
            environment={environment}
            onConnect={connectModelServer}
            servers={servers}
          />
        </AiList>
      ) : null}
      {automaticUpdates ? (
        <AutomaticUpdatesSetting
          busy={pending !== null}
          onChange={setAutomaticUpdates}
          view={automaticUpdates}
        />
      ) : null}
      {children}
      {backgroundModels}
      {footer}
    </>
  );
}

function AiList({
  children,
  id,
  title,
}: {
  readonly children: ReactNode;
  readonly id: string;
  readonly title: string;
}) {
  return (
    <section aria-labelledby={id} className="settings-group">
      <h2 className="settings-group__title" id={id}>
        {title}
      </h2>
      <ul className="card ai-list">{children}</ul>
    </section>
  );
}

/** An account's trouble in a word or two. One that is ready says nothing. */
function accountStatusWord(
  status: NonNullable<ReturnType<typeof aiEngineAccountRow>["status"]>,
): StatusWords {
  switch (status.label) {
    case "Off":
    case "Preparing":
    case "Starting":
      return { label: status.label, tone: "quiet" };
    default:
      return status;
  }
}

/** The page's one way to add an account: to which engine, or to a model server. */
function AddAccountMenu({
  disabled,
  engines,
  onEngine,
  onServer,
  refused,
}: {
  readonly disabled: boolean;
  readonly engines: readonly { readonly engine: EngineGroup; readonly working: boolean }[];
  readonly onEngine: (engine: EngineGroup) => void;
  /** Null where this computer can't use one. */
  readonly onServer: (() => void) | null;
  /** The company takes none, which the button says itself. */
  readonly refused: boolean;
}) {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  if (engines.length === 0 && onServer === null && !refused) return null;
  const item = (key: string, mark: ReactNode, label: string, held: boolean, add: () => void) => (
    <button
      className="picker__row"
      disabled={held}
      key={key}
      onClick={() => {
        setOpen(false);
        add();
      }}
      role="menuitem"
      type="button"
    >
      {mark}
      <span className="picker__label-stack">
        <span className="picker__label">{label}</span>
      </span>
    </button>
  );
  return (
    <>
      <AddButton
        aria-expanded={open}
        aria-haspopup="menu"
        className="btn btn--primary btn--small"
        disabled={disabled}
        kind="accounts"
        onClick={() => setOpen((value) => !value)}
        ref={anchorRef}
      >
        <Icon name="plus" />
        Add account
      </AddButton>
      {open && anchorRef.current ? (
        <Popover
          align="end"
          anchor={anchorRef.current}
          below
          className="settings-row-menu"
          label="Add account"
          onClose={() => setOpen(false)}
        >
          {engines.map(({ engine, working }) =>
            item(
              engine.driverKind,
              <EngineMark driverKind={engine.driverKind} />,
              engine.engineName,
              working,
              () => onEngine(engine),
            ),
          )}
          {onServer ? item("server", <EngineMark server />, "Model server", false, onServer) : null}
        </Popover>
      ) : null}
    </>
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
    <div className="card">
      <div className="card__row">
        <span className="card__row-body">
          <span className="card__row-title">{view.title}</span>
          <span className="card__row-detail" id="ai-updates-detail">
            {view.description}
          </span>
        </span>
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
    </div>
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
