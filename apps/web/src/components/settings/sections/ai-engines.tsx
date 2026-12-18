import { useModelAccess, useUnreadableResources } from "@opensteer/client/react";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useSearchParams } from "react-router";
import { harnessDriverLabel } from "@opensteer/core";
import type {
  AutomaticModelsView,
  HarnessAuthKind,
  HarnessSourceDescriptor,
  HostApiCommandInput,
  MachineSummary,
} from "@opensteer/protocol";
import {
  accountCreateRequest,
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
  directSource,
  engineGroups,
  engineInstallRequest,
  engineInstalled,
  engineStatus,
  engineUpdateRequest,
  getAutomaticModels,
  notUsedForBackgroundWork,
  isModelServerSource,
  modelServerKey,
  mutationIdempotencyKey,
  startHarnessAuthentication,
  observedAccountConnection,
  unwrapRpcResult,
  type AddAccountChoice,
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
import { UsageMeter } from "../../usage-meter.js";
import {
  SectionHeader,
  SettingsError,
  SettingsGroup,
  SettingsRow,
  SettingsSelect,
  SettingsUnreadable,
} from "../primitives.js";
import { useSettingsRead } from "../use-settings-read.js";
import { AddAccountDialog } from "./add-account-dialog.js";
import { ModelSettingsDialog } from "./model-settings-dialog.js";
import {
  ModelServersCard,
  type ModelServerAccountRow,
  type ModelServerConnection,
} from "./model-servers-card.js";

type HarnessCatalog = EnvironmentSummary["harnessCatalogs"][number];

const accountKinds = ["environment", "harness", "harness-catalog"] as const;

export function AiEnginesSection() {
  const { addHarnessAccount, hostClient, openHarnessAuthentication, placements, snapshot } =
    useShell();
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

type AiEngineRowState =
  | { readonly id: string; readonly kind: "confirm-remove" | "confirm-sign-out" }
  | { readonly id: string; readonly kind: "rename"; readonly name: string };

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
  readonly onAuthenticate: ((placement: ThreadPlacementOption) => void) | null;
  readonly onError: (message: string) => void;
  readonly placements: readonly ThreadPlacementOption[];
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
  const [rowState, setRowState] = useState<AiEngineRowState | null>(null);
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
    setRowState(null);
    setAdding(null);
    setConfiguringModels(null);
  }
  const [justAdded, setJustAdded] = useState<string | null>(null);
  useEffect(() => {
    if (justAdded === null) return;
    document.querySelector(".settings-account.is-just-added")?.scrollIntoView({ block: "nearest" });
  }, [justAdded]);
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
  ) =>
    accountCreateRequest({
      choice,
      driverKind: engine.driverKind,
      engineName: engine.engineName,
      environmentId: target.id,
      harnesses,
    });

  const startAdding = (engine: EngineGroup, choice: AddAccountChoice, continued: boolean) => {
    if (!environment || !onAddAccount) return;
    setRowState(null);
    onAddAccount({
      continued,
      onAdded: setJustAdded,
      ...(engine.sources.length > 1
        ? { otherSources: () => setAdding({ continued: true, engine }) }
        : {}),
      request: createRequest(environment, engine, choice),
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
    setRowState(null);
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

  const signOut = (profile: HarnessSummary, catalog: HarnessCatalog | undefined) => {
    const connectionSlot = catalog?.connections.find(
      (connection) => connection.status === "connected" && connection.logoutSupported,
    )?.connectionSlot;
    run(
      `logout:${profile.id}`,
      async () => {
        await client.dispatch({
          ...(connectionSlot ? { connectionSlot } : {}),
          environmentId: profile.environmentId,
          harnessInstanceId: profile.id,
          idempotencyKey: mutationIdempotencyKey(`harness-logout:${profile.id}`),
          type: "harness.authentication.logout",
        });
        await client.refresh();
      },
      () => setRowState(null),
    );
  };

  const refreshCatalog = async (profile: HarnessSummary) => {
    unwrapRpcResult(
      await client.rpc["harness.catalog.refresh"]({
        environmentId: profile.environmentId,
        harnessInstanceId: profile.id,
      }),
    );
    await client.refresh();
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

  // An engine installed from the list leaves it for a card of its own. Focus
  // waits on its name, and follows it to the card unless the person moved on.
  const followingInstall = useRef<string | null>(null);
  useEffect(() => {
    const driverKind = followingInstall.current;
    if (driverKind === null) return;
    const target = document.getElementById(engineFocusId(driverKind));
    const active = document.activeElement;
    if (active === target) return;
    followingInstall.current = null;
    if (target && (active === null || active === document.body))
      target.focus({ preventScroll: true });
  });

  const selectAction = (
    profile: HarnessSummary,
    catalog: HarnessCatalog | undefined,
    placement: ThreadPlacementOption | undefined,
    action: AiEngineAction,
  ) => {
    switch (action.id) {
      case "refresh-models":
        run(`refresh:${profile.id}`, () => refreshCatalog(profile));
        return;
      case "models":
        setConfiguringModels(profile.id);
        return;
      case "add-connection":
      case "sign-in":
        if (placement && onAuthenticate) onAuthenticate(placement);
        return;
      case "make-default":
        run(`default:${profile.id}`, () =>
          client.dispatch({
            environmentId: profile.environmentId,
            harnessInstanceId: profile.id,
            idempotencyKey: mutationIdempotencyKey(`harness-default:${profile.id}`),
            type: "harness.default.set",
          }),
        );
        return;
      case "rename":
        setRowState({ id: profile.id, kind: "rename", name: profile.name });
        return;
      case "remove":
        setRowState({ id: profile.id, kind: "confirm-remove" });
        return;
      case "sign-out":
        if (profile.stateKind === "ambient") {
          setRowState({ id: profile.id, kind: "confirm-sign-out" });
          return;
        }
        signOut(profile, catalog);
        return;
      case "toggle-enabled":
        run(`enabled:${profile.id}`, () =>
          client.dispatch({
            enabled: !profile.enabled,
            environmentId: profile.environmentId,
            harnessInstanceId: profile.id,
            idempotencyKey: mutationIdempotencyKey(`harness-enabled:${profile.id}`),
            type: "harness.enabled.set",
          }),
        );
        return;
    }
  };

  const rename = (event: FormEvent<HTMLFormElement>, profile: HarnessSummary, name: string) => {
    event.preventDefault();
    const next = name.trim();
    if (!next || pending !== null) return;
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
        client.dispatch({
          environmentId: profile.environmentId,
          harnessInstanceId: profile.id,
          idempotencyKey: mutationIdempotencyKey(`harness-rename:${profile.id}`),
          name: next,
          type: "harness.rename",
        }),
      () => setRowState(null),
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

  const chooseComputer = (id: string) => {
    setPick({ id, linkedId });
  };
  const { accountsDetail, shortcut } = computers;

  /** One account's row: its rename form while renaming, otherwise its facts and actions. */
  const renderAccount = (
    profile: HarnessSummary,
    engineName: string,
    unavailableReason: string | null,
  ): ReactNode => {
    const catalog = environment.harnessCatalogs.find(
      (candidate) => candidate.harnessInstanceId === profile.id,
    );
    const placement = placements.find(
      (candidate) =>
        candidate.environmentId === environment.id && candidate.harnessInstanceId === profile.id,
    );
    const state = rowState?.id === profile.id ? rowState : null;
    if (state?.kind === "rename") {
      return (
        <form
          className="card__form settings-ai-engine-form"
          key={profile.id}
          onSubmit={(event) => rename(event, profile, state.name)}
        >
          <label className="field">
            <span className="field__label">Name for this account</span>
            <input
              autoFocus
              className="text-input"
              disabled={pending !== null}
              maxLength={120}
              onChange={(event) => setRowState({ ...state, name: event.target.value })}
              onKeyDown={(event) => {
                if (event.key === "Escape") setRowState(null);
              }}
              required
              value={state.name}
            />
            <span className="field__hint">
              For example, “Work” or “Personal”. Shown wherever this account is named.
            </span>
          </label>
          <div className="settings-ai-engine-form__actions">
            <button
              className="btn btn--primary btn--small"
              disabled={!state.name.trim() || pending !== null}
              type="submit"
            >
              {pending === `rename:${profile.id}` ? "Saving…" : "Save name"}
            </button>
            <button
              className="btn btn--ghost btn--small"
              disabled={pending !== null}
              onClick={() => setRowState(null)}
              type="button"
            >
              Cancel
            </button>
          </div>
        </form>
      );
    }
    const source = accountSource(environment, profile);
    const actions = aiEngineActions({
      catalog,
      environment,
      profile,
      setupOpenable: placement?.setupAvailable === true && onAuthenticate !== null,
      source,
    });
    return (
      <AccountRow
        notUsedForBackground={notUsedForBackground.includes(profile.id)}
        action={
          state?.kind === "confirm-remove" ? (
            <ConfirmActions
              busy={pending === `remove:${profile.id}`}
              disabled={pending !== null}
              label="Remove"
              onCancel={() => setRowState(null)}
              onConfirm={() =>
                run(
                  `remove:${profile.id}`,
                  () =>
                    client.dispatch({
                      environmentId: profile.environmentId,
                      harnessInstanceId: profile.id,
                      idempotencyKey: mutationIdempotencyKey(`harness-delete:${profile.id}`),
                      type: "harness.delete",
                    }),
                  () => setRowState(null),
                )
              }
              pendingLabel="Removing…"
            />
          ) : state?.kind === "confirm-sign-out" ? (
            <ConfirmActions
              busy={pending === `logout:${profile.id}`}
              disabled={pending !== null}
              label="Sign out"
              onCancel={() => setRowState(null)}
              onConfirm={() => signOut(profile, catalog)}
              pendingLabel="Signing out…"
            />
          ) : (
            <>
              {actions.primary ? (
                <button
                  className="btn btn--primary btn--small"
                  disabled={pending !== null}
                  onClick={() =>
                    actions.primary && selectAction(profile, catalog, placement, actions.primary)
                  }
                  type="button"
                >
                  {actions.primary.label}
                </button>
              ) : null}
              {actions.menu.length > 0 ? (
                <AiEngineRowMenu
                  disabled={pending !== null}
                  facts={aiEngineAccountFacts({
                    catalog,
                    engineName,
                    profile,
                    source,
                    unavailableReason,
                  })}
                  items={actions.menu}
                  label={`More actions for ${profile.name}`}
                  onSelect={(action) => selectAction(profile, catalog, placement, action)}
                />
              ) : null}
            </>
          )
        }
        catalog={catalog}
        confirming={
          state?.kind === "confirm-remove"
            ? profile.stateKind === "ambient"
              ? `Remove this account from ${computerName}? The ${engineName} CLI on that computer keeps its sign-in — only Opensteer stops using it. An account an active Thread is using cannot be removed.`
              : `Remove this account from ${computerName}? Its sign-in is deleted. An account an active Thread is using cannot be removed.`
            : state?.kind === "confirm-sign-out"
              ? `This account shares its sign-in with the ${engineName} CLI on that computer, so signing out here signs the CLI out too.`
              : null
        }
        engineName={engineName}
        environment={environment}
        justAdded={justAdded === profile.id}
        key={profile.id}
        profile={profile}
        source={source}
        unavailableReason={unavailableReason}
      />
    );
  };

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

  const serverAccounts: ModelServerAccountRow[] = serverProfiles.map((profile) => {
    const advertised = environment.harnessDrivers.find(
      (driver) => driver.driverKind === profile.driverKind,
    );
    return {
      node: renderAccount(
        profile,
        harnessDriverLabel(profile.driverKind),
        advertised?.readiness === "unavailable" ? advertised.reason : null,
      ),
      serverKey: modelServerKey(profile.endpoint?.runtime, profile.endpoint?.baseUrl ?? profile.id),
    };
  });

  return (
    <>
      {adding ? (
        <AddAccountDialog
          continued={adding.continued}
          engineName={adding.engine.engineName}
          onClose={() => setAdding(null)}
          onSubmit={(choice) => {
            setAdding(null);
            startAdding(adding.engine, choice, true);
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
      <SettingsGroup
        action={
          computers.options.length > 1 ? (
            <SettingsSelect
              label="Computer"
              onChange={chooseComputer}
              options={computers.options.map(({ id, label }) => ({ label, value: id }))}
              value={environment.id}
            />
          ) : null
        }
        detail={
          shortcut ? (
            <>
              {accountsDetail ? `${accountsDetail} · ` : null}
              <button
                className="settings-link"
                onClick={() => chooseComputer(shortcut.id)}
                type="button"
              >
                {shortcut.label}
              </button>
            </>
          ) : (
            accountsDetail
          )
        }
        heading="AI accounts"
        headingId="settings-ai-accounts"
        plain
      >
        <div className="settings-engines">
          {installed.map((engine) => (
            <EngineCard
              addDisabled={pending !== null || signInAfterCreate !== null}
              busy={pending !== null}
              engine={engine}
              key={engine.driverKind}
              onAdd={() => addAccount(engine)}
              onStep={(kind) => (kind === "install" ? installEngine(engine) : updateEngine(engine))}
              status={statusOf(engine)}
            >
              {engine.profiles.map((profile) =>
                renderAccount(profile, engine.engineName, engine.unavailableReason),
              )}
            </EngineCard>
          ))}
          {installed.length === 0 ? (
            <div className="card">
              <p className="card__empty">
                {environment.connected
                  ? `${computerName} has no agents installed.`
                  : `Reconnect ${computerName} to see its agents.`}
              </p>
            </div>
          ) : null}
          {installable.length > 0 ? (
            <InstallableEngines
              busy={pending !== null}
              engines={installable}
              onInstall={(engine) => {
                followingInstall.current = engine.driverKind;
                installEngine(engine);
              }}
              statusOf={statusOf}
            />
          ) : null}
        </div>
      </SettingsGroup>
      {automaticUpdates ? (
        <AutomaticUpdatesSetting
          busy={pending !== null}
          onChange={setAutomaticUpdates}
          view={automaticUpdates}
        />
      ) : null}
      <ModelServersCard
        accounts={serverAccounts}
        client={client}
        computerName={computerName}
        connecting={pending?.startsWith("connect:") ? pending.slice("connect:".length) : null}
        disabled={pending !== null || signInAfterCreate !== null}
        environment={environment}
        onConnect={connectModelServer}
        where={computers.serversDetail}
      />
      {children}
      {backgroundModels}
    </>
  );
}

/**
 * Where keyboard focus waits on an engine while a step runs: its card's
 * heading, or its name in the install list until it becomes a card.
 */
function engineFocusId(driverKind: string) {
  return `settings-engine-${driverKind}`;
}

/** The engine's lab mark, or a terminal for an engine no lab is named for. */
function EngineMark({ driverKind }: { readonly driverKind: string }) {
  const providerId = engineProviderId(driverKind);
  return (
    <span aria-hidden className="settings-engine__mark">
      {providerId !== null ? <ProviderLogo providerId={providerId} /> : <Icon name="terminal" />}
    </span>
  );
}

/**
 * One engine on this work location, as one card: its name over one status
 * line, and Add account always in the same place. Under them, only when there
 * is something to say, why a step failed and how to do it by hand; then the
 * engine's accounts, lined up under its name.
 */
function EngineCard({
  addDisabled,
  busy,
  children,
  engine,
  onAdd,
  onStep,
  status,
}: {
  readonly addDisabled: boolean;
  readonly busy: boolean;
  readonly children: ReactNode;
  readonly engine: EngineGroup;
  readonly onAdd: () => void;
  readonly onStep: (kind: "install" | "update") => void;
  readonly status: EngineStatus;
}) {
  const headingId = engineFocusId(engine.driverKind);
  const heading = useRef<HTMLHeadingElement>(null);
  const [manualOpen, setManualOpen] = useState(false);
  // The step's button goes away once it starts. Keep keyboard focus on this
  // same engine and let its status line announce the progress.
  const step = (kind: "install" | "update") => {
    heading.current?.focus({ preventScroll: true });
    onStep(kind);
  };
  // An engine with no account says why once, unless Add account says it.
  const empty =
    engine.profiles.length > 0 || engine.addable
      ? null
      : (engine.unavailableReason ?? `No ${engine.engineName} account on this computer.`);
  return (
    <section aria-labelledby={headingId} className="card settings-engine">
      <header className="settings-engine__head">
        <EngineMark driverKind={engine.driverKind} />
        <div className="settings-engine__heading">
          <h3 className="settings-engine__title" id={headingId} ref={heading} tabIndex={-1}>
            {engine.engineName}
          </h3>
          <EngineStatusLine
            busy={busy}
            manualId={`${headingId}-manual`}
            manualOpen={manualOpen}
            onManual={() => setManualOpen((open) => !open)}
            onStep={step}
            status={status}
          />
        </div>
        {engine.addable ? (
          <button
            aria-label={`Add account for ${engine.engineName}`}
            className="btn btn--small settings-engine__add"
            disabled={addDisabled || status.working}
            onClick={onAdd}
            type="button"
          >
            <Icon name="plus" />
            Add account
          </button>
        ) : null}
      </header>
      <EngineNotes manualId={`${headingId}-manual`} manualOpen={manualOpen} status={status} />
      {children}
      {empty !== null ? <p className="settings-engine__empty">{empty}</p> : null}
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
 * Engines this computer could run once installed, folded into one line so the
 * engines in use lead the page. An install under way, or one that failed,
 * keeps the list open so its progress stays in view.
 */
function InstallableEngines({
  busy,
  engines,
  onInstall,
  statusOf,
}: {
  readonly busy: boolean;
  readonly engines: readonly EngineGroup[];
  readonly onInstall: (engine: EngineGroup) => void;
  readonly statusOf: (engine: EngineGroup) => EngineStatus;
}) {
  const [open, setOpen] = useState(false);
  const rows = engines.map((engine) => ({ engine, status: statusOf(engine) }));
  const expanded = open || rows.some(({ status }) => status.working || status.tone === "bad");
  return (
    <section aria-labelledby="settings-engines-more-title" className="card settings-engines__more">
      <button
        aria-controls="settings-engines-more"
        aria-expanded={expanded}
        className="settings-engines__toggle"
        onClick={() => setOpen(!expanded)}
        type="button"
      >
        <span className="settings-engines__toggle-text">
          <span id="settings-engines-more-title">
            {engines.length === 1
              ? "1 more engine you can install"
              : `${engines.length} more engines you can install`}
          </span>{" "}
          <span className="settings-engines__toggle-names">
            {engines.map((engine) => engine.engineName).join(", ")}
          </span>
        </span>
        <Icon name="chevron-right" />
      </button>
      <div hidden={!expanded} id="settings-engines-more">
        {rows.map(({ engine, status }) => (
          <InstallableEngine
            busy={busy}
            engine={engine}
            key={engine.driverKind}
            onInstall={() => onInstall(engine)}
            status={status}
          />
        ))}
      </div>
    </section>
  );
}

function InstallableEngine({
  busy,
  engine,
  onInstall,
  status,
}: {
  readonly busy: boolean;
  readonly engine: EngineGroup;
  readonly onInstall: () => void;
  readonly status: EngineStatus;
}) {
  const [commandOpen, setCommandOpen] = useState(false);
  const name = useRef<HTMLSpanElement>(null);
  const { action, manual } = status;
  const focusId = engineFocusId(engine.driverKind);
  const commandId = `${focusId}-install`;
  const line = status.working ? status.label : (status.detail ?? status.label);
  // Install goes away once it starts: keep focus on this engine, whose status
  // announces the progress.
  const install = () => {
    name.current?.focus({ preventScroll: true });
    onInstall();
  };
  return (
    <div className="settings-engines__installable">
      <div className="card__row">
        <EngineMark driverKind={engine.driverKind} />
        <span className="card__row-body">
          <span className="card__row-title" id={focusId} ref={name} tabIndex={-1}>
            {engine.engineName}
          </span>
          <span
            className={`card__row-detail${status.tone === "bad" ? " settings-engine__detail--bad" : ""}`}
            role="status"
          >
            {status.working ? <span aria-hidden className="spinner spinner--tiny" /> : null}
            {line}
          </span>
        </span>
        <span className="card__row-actions">
          {action ? (
            <button
              aria-label={action.accessibleLabel}
              className="btn btn--small"
              disabled={busy}
              onClick={install}
              type="button"
            >
              {action.label}
            </button>
          ) : null}
          {manual && !manual.open && manual.command !== null ? (
            <button
              aria-controls={commandId}
              aria-expanded={commandOpen}
              className="btn btn--small btn--ghost"
              onClick={() => setCommandOpen((open) => !open)}
              type="button"
            >
              {manual.label}
            </button>
          ) : manual && manual.url !== null ? (
            <ExternalLink
              aria-label={`How to install ${engine.engineName}`}
              className="btn btn--small btn--ghost"
              href={manual.url}
            >
              {manual.label}
              <Icon name="external-link" />
            </ExternalLink>
          ) : null}
        </span>
      </div>
      {manual?.command != null ? (
        <div
          className="settings-engines__command"
          hidden={!(manual.open || commandOpen)}
          id={commandId}
        >
          <CopyBlock
            className="settings-engine__command"
            label={manual.lead}
            value={manual.command}
          />
        </div>
      ) : null}
    </div>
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
    <SettingsGroup heading={null} headingId="settings-engine-updates">
      <SettingsRow
        action={
          <label className="settings-switch-target">
            <input
              aria-describedby="settings-engine-updates-detail"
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
        }
        className="settings-engine-updates"
        detail={<span id="settings-engine-updates-detail">{view.description}</span>}
        title={view.title}
      />
    </SettingsGroup>
  );
}

/**
 * How an account came to be signed in and what it offers: true, but rarely what
 * a person came to the row for, so it waits behind the row's menu.
 */
export function aiEngineAccountFacts({
  catalog,
  engineName,
  profile,
  source,
  unavailableReason,
}: {
  readonly catalog: HarnessCatalog | undefined;
  readonly engineName: string;
  readonly profile: HarnessSummary;
  readonly source: HarnessSourceDescriptor | null;
  readonly unavailableReason: string | null;
}): readonly string[] {
  if (isModelServerSource(source)) return [];
  const connection = catalog ? observedAccountConnection(catalog.connections) : null;
  const origin = [
    source === null
      ? // An engine the Runner cannot run advertises no sources at all, so the
        // account's source is missing for a reason the status line already
        // gives; only a source an available engine dropped is worth naming.
        unavailableReason !== null
        ? null
        : "A source this agent no longer offers here"
      : source.kind === "first-party"
        ? null
        : source.kind === "compatible-endpoint" && connection
          ? `${source.label} · ${connection.label}`
          : source.label,
    connection?.authKind !== undefined ? authKindLabel(connection.authKind) : null,
    profile.stateKind === "ambient"
      ? `Shares the ${engineName} CLI’s sign-in on this computer`
      : "Its own sign-in, kept on this computer",
  ]
    .filter((part): part is string => part !== null)
    .join(" · ");
  if (catalog?.status !== "ready" || !profile.enabled) return [origin];
  const needingContext = catalog.models.filter((model) => model.needsContextWindow).length;
  const models = [
    `${catalog.models.length} ${catalog.models.length === 1 ? "model" : "models"}`,
    needingContext > 0
      ? `${needingContext} ${needingContext === 1 ? "needs" : "need"} a context size`
      : null,
    catalog.capturedAt ? `Updated ${new Date(catalog.capturedAt).toLocaleString()}` : null,
  ]
    .filter((part): part is string => part !== null)
    .join(" · ");
  return [origin, models];
}

/**
 * One account of an engine: who it is and how much plan is left. A chip appears
 * only when something needs attention, and a confirmation replaces the facts
 * with the question.
 */
function AccountRow({
  action,
  catalog,
  confirming,
  engineName,
  environment,
  justAdded,
  notUsedForBackground,
  profile,
  source,
  unavailableReason,
}: {
  readonly notUsedForBackground: boolean;
  readonly action: ReactNode;
  readonly catalog: HarnessCatalog | undefined;
  readonly confirming: string | null;
  readonly engineName: string;
  readonly environment: EnvironmentSummary;
  readonly justAdded: boolean;
  readonly profile: HarnessSummary;
  readonly source: HarnessSourceDescriptor | null;
  readonly unavailableReason: string | null;
}) {
  const account = aiEngineAccountRow({
    catalog,
    engineName,
    environment,
    profile,
    source,
    unavailableReason,
  });
  return (
    <SettingsRow
      action={action}
      className={`settings-account settings-ai-engine-row${confirming ? " is-confirming" : ""}${justAdded ? " is-just-added" : ""}`}
      detail={
        confirming ??
        (account.line !== null || account.connection ? (
          <span className="settings-account__facts">
            {account.line !== null ? (
              <span className="settings-account__line">{account.line}</span>
            ) : null}
            {account.connection && source?.quota === "windows" ? (
              <UsageMeter connection={account.connection} />
            ) : null}
          </span>
        ) : undefined)
      }
      title={
        <>
          {account.name}
          {profile.isDefault ? <span className="chip chip--accent">Default</span> : null}
          {notUsedForBackground ? (
            <span className="chip chip--muted">{notUsedForBackgroundWork}</span>
          ) : null}
          {account.status ? (
            <span className={`chip chip--${account.status.tone}`}>{account.status.label}</span>
          ) : null}
        </>
      }
    />
  );
}

function ConfirmActions({
  busy,
  disabled,
  label,
  onCancel,
  onConfirm,
  pendingLabel,
}: {
  readonly busy: boolean;
  readonly disabled: boolean;
  readonly label: string;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
  readonly pendingLabel: string;
}) {
  return (
    <>
      <button
        className="btn btn--danger btn--small"
        disabled={disabled}
        onClick={onConfirm}
        type="button"
      >
        {busy ? pendingLabel : label}
      </button>
      <button
        className="btn btn--ghost btn--small"
        disabled={disabled}
        onClick={onCancel}
        type="button"
      >
        Cancel
      </button>
    </>
  );
}

function AiEngineRowMenu({
  disabled,
  facts,
  items,
  label,
  onSelect,
}: {
  readonly disabled: boolean;
  readonly facts: readonly string[];
  readonly items: readonly AiEngineAction[];
  readonly label: string;
  readonly onSelect: (action: AiEngineAction) => void;
}) {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement | null>(null);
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
          {facts.length > 0 ? (
            <div className="settings-row-menu__facts">
              {facts.map((fact) => (
                <p key={fact}>{fact}</p>
              ))}
            </div>
          ) : null}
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
