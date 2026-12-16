import { useModelAccess, useUnreadableResources } from "@opensteer/client/react";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useSearchParams } from "react-router";
import { harnessDriverLabel } from "@opensteer/core";
import type {
  AutomaticModelsView,
  HarnessAuthKind,
  HarnessSourceDescriptor,
  HarnessInstallation,
  HostApiCommandInput,
} from "@opensteer/protocol";
import {
  deploymentStatusLabel,
  type DeploymentStatus,
} from "@opensteer/protocol/deployment-status";
import {
  accountCreateRequest,
  accountSource,
  aiEngineAccountRow,
  aiEngineActions,
  aiSettingsEnvironment,
  cloudAiOffline,
  backgroundModelRows,
  backgroundModelsFileError,
  backgroundModelsNote,
  backgroundModelsTitle,
  directSource,
  engineGroups,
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
  type EngineGroup,
  type HarnessAuthenticationRun,
  type EnvironmentSummary,
  type HarnessSummary,
  type HostClient,
  type ThreadPlacementOption,
} from "@opensteer/client/host";
import { outcomeWords, runAction } from "../../use-action.js";
import type { AddHarnessAccount } from "../../account-sign-in-dialog.js";
import { useShell } from "../../app-shell.js";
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
        client={hostClient}
        environments={snapshot.environments}
        harnesses={snapshot.harnesses}
        notUsedForBackground={background.data?.excludedAccounts ?? []}
        onAddAccount={addHarnessAccount}
        onAuthenticate={openHarnessAuthentication}
        onError={(message) => toast.error(message)}
        placements={placements}
        updatesAvailable={snapshot.harnessUpdateAvailable === true}
      />
      <ModelAccessSettings client={hostClient} />
      {hostClient.automaticModelsAvailable?.() ? (
        <BackgroundModelsGroup error={background.error !== null} view={background.data} />
      ) : null}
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

function BackgroundModelsGroup({
  error,
  view,
}: {
  readonly error: boolean;
  readonly view: AutomaticModelsView | null;
}) {
  const fileError = view ? backgroundModelsFileError(view) : null;
  return (
    <SettingsGroup
      heading={backgroundModelsTitle}
      headingId="background-models"
      note={backgroundModelsNote}
    >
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

export function installationUpdateLabel(update: HarnessInstallation["update"]): string {
  switch (update) {
    case "available":
      return "Update available";
    case "current":
      return "Up to date";
    case "manual":
      return "Update on computer";
    case "unknown":
      return "Update status unavailable";
    case "updating":
      return "Updating…";
    case "succeeded":
      return "Updated";
    case "failed":
      return "Update failed";
  }
}

/**
 * The line under an installed engine: how to update one Opensteer cannot
 * update or whose update failed, and otherwise the Runner's own sentence, such
 * as Opensteer's own copy running while every copy here is too old.
 */
export function installationDetailLine(installation: HarnessInstallation): string | null {
  const { detail, manualCommand, update } = installation;
  if (update === "failed" || update === "manual") {
    const sentence =
      detail ??
      (update === "manual" ? "Update this agent on its computer." : "The update did not finish.");
    return manualCommand ? `${sentence} Run ${manualCommand}.` : sentence;
  }
  return update === "succeeded" || update === "updating" ? null : (detail ?? null);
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
  client,
  environments,
  harnesses,
  onAddAccount,
  onAuthenticate,
  onError,
  notUsedForBackground = [],
  placements,
  updatesAvailable = false,
}: {
  readonly client: HostClient;
  readonly environments: readonly EnvironmentSummary[];
  readonly harnesses: readonly HarnessSummary[];
  readonly onAddAccount: ((input: AddHarnessAccount) => void) | null;
  readonly onAuthenticate: ((placement: ThreadPlacementOption) => void) | null;
  readonly onError: (message: string) => void;
  readonly placements: readonly ThreadPlacementOption[];
  readonly updatesAvailable?: boolean;
  /** Accounts settings.json keeps out of background work. */
  readonly notUsedForBackground?: readonly string[];
}) {
  // A link from the composer names the work location it was about, so the
  // page opens on that one rather than on whichever sorts first.
  const [searchParams] = useSearchParams();
  const [requestedEnvironmentId, setRequestedEnvironmentId] = useState<string | null>(
    searchParams.get("location") ?? aiSettingsEnvironment(environments, null)?.id ?? null,
  );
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
  const environment = aiSettingsEnvironment(environments, requestedEnvironmentId);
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
      whereLabel: environment.name,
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
    run(`install:${engine.driverKind}`, async () => {
      const result = await client.dispatch({
        driverKind: engine.driverKind,
        environmentId: environment.id,
        idempotencyKey: mutationIdempotencyKey(
          `harness-install:${environment.id}:${engine.driverKind}`,
        ),
        type: "harness.install",
      });
      if (result.type !== "harness.install") throw new Error("AI engine install command mismatch.");
      await client.refresh();
    });
  };

  const updateEngine = (engine: EngineGroup) => {
    if (!environment || pending || !engine.installation) return;
    run(`update:${engine.driverKind}`, async () => {
      const result = await client.dispatch({
        driverKind: engine.driverKind,
        environmentId: environment.id,
        idempotencyKey: mutationIdempotencyKey(
          `harness-update:${environment.id}:${engine.driverKind}`,
        ),
        type: "harness.update",
      });
      if (result.type !== "harness.update") throw new Error("AI engine update command mismatch.");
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

  if (!environment) {
    return (
      <div className="card">
        <p className="card__empty">No work location is attached to this Opensteer yet.</p>
      </div>
    );
  }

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
              ? `Remove this account from ${environment.name}? The ${engineName} CLI on that computer keeps its sign-in — only Opensteer stops using it. An account an active Thread is using cannot be removed.`
              : `Remove this account from ${environment.name}? Its sign-in is deleted. An account an active Thread is using cannot be removed.`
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
          whereLabel={environment.name}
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
      {environments.length > 1 ? (
        <SettingsRow
          className="settings-location"
          title="Work location"
          detail={environmentStatusLabel(environment)}
          action={
            <SettingsSelect
              label="Work location"
              value={environment.id}
              options={environments.map((candidate) => ({
                value: candidate.id,
                label: candidate.name,
              }))}
              onChange={(id) => {
                setRequestedEnvironmentId(id);
                setRowState(null);
              }}
            />
          }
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
      <SettingsGroup heading="AI accounts" headingId="settings-ai-accounts">
        {engines.map((engine) => {
          const providerId = engineProviderId(engine.driverKind);
          const headingId = `settings-engine-${engine.driverKind}`;
          return (
            <section
              aria-labelledby={headingId}
              className="settings-engine settings-provider"
              key={engine.driverKind}
            >
              <header className="settings-engine__head">
                <span className="settings-engine__mark">
                  {providerId !== null ? (
                    <ProviderLogo providerId={providerId} />
                  ) : (
                    <Icon name="terminal" />
                  )}
                </span>
                <h3 className="settings-engine__title" id={headingId}>
                  {engine.engineName}
                </h3>
                {engine.profiles.length === 0 && engine.addable ? (
                  <span className="settings-engine__count">No account</span>
                ) : null}
                {engine.installation ? (
                  <span className="settings-engine__update-state" role="status">
                    {installationUpdateLabel(engine.installation.update)}
                  </span>
                ) : null}
                {updatesAvailable &&
                engine.installation &&
                (engine.installation.update === "available" ||
                  engine.installation.update === "unknown" ||
                  engine.installation.update === "failed") ? (
                  <button
                    className="btn btn--small btn--ghost settings-engine__update"
                    disabled={pending !== null}
                    onClick={() => updateEngine(engine)}
                    type="button"
                  >
                    {pending === `update:${engine.driverKind}` ? "Updating…" : "Update"}
                  </button>
                ) : null}
                {engine.install &&
                (engine.install.status === "installing" ||
                  pending === `install:${engine.driverKind}`) ? (
                  <span className="settings-engine__update-state" role="status">
                    Installing…
                  </span>
                ) : null}
                {environment.connected &&
                environment.harnessAuthenticationAllowed &&
                engine.install &&
                (engine.install.status === "available" || engine.install.status === "failed") &&
                pending !== `install:${engine.driverKind}` ? (
                  <button
                    className="btn btn--small settings-engine__add"
                    disabled={pending !== null}
                    onClick={() => installEngine(engine)}
                    type="button"
                  >
                    {engine.install.status === "failed" ? "Retry install" : "Install"}
                  </button>
                ) : null}
                {engine.addable ? (
                  <button
                    className="btn btn--small settings-engine__add"
                    disabled={pending !== null || signInAfterCreate !== null}
                    onClick={() => addAccount(engine)}
                    type="button"
                  >
                    Add account
                  </button>
                ) : null}
              </header>
              {engine.install?.status === "failed" && engine.install.detail ? (
                <p className="settings-engine__update-detail" role="status">
                  {engine.install.detail}
                </p>
              ) : null}
              {engine.installation && installationDetailLine(engine.installation) ? (
                <p className="settings-engine__update-detail" role="status">
                  {installationDetailLine(engine.installation)}
                </p>
              ) : null}
              {engine.profiles.map((profile) =>
                renderAccount(profile, engine.engineName, engine.unavailableReason),
              )}
              {engine.profiles.length === 0 && !engine.addable ? (
                <p className="card__empty">
                  {engine.install && engine.install.status !== "manual"
                    ? engine.install.status === "installing" ||
                      pending === `install:${engine.driverKind}`
                      ? `Installing ${engine.engineName} on this computer…`
                      : engine.install.status === "failed"
                        ? engine.install.manualCommand
                          ? `Retry above, or install manually with ${engine.install.manualCommand}.`
                          : `Retry above to install ${engine.engineName} on this computer.`
                        : `${engine.engineName} is not installed on this computer yet.`
                    : (engine.unavailableReason ??
                      `No ${engine.engineName} account on this computer.`)}
                </p>
              ) : null}
            </section>
          );
        })}
        {engines.length === 0 ? (
          <p className="card__empty">
            {environment.connected
              ? "This work location has no agents installed."
              : "Reconnect this work location to see its agents."}
          </p>
        ) : null}
      </SettingsGroup>
      <ModelServersCard
        accounts={serverAccounts}
        client={client}
        connecting={pending?.startsWith("connect:") ? pending.slice("connect:".length) : null}
        disabled={pending !== null || signInAfterCreate !== null}
        environment={environment}
        onConnect={connectModelServer}
      />
    </>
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

/**
 * A work location uses the same status words as everything else in the product.
 */
function environmentStatusLabel(environment: EnvironmentSummary): string {
  return deploymentStatusLabel(environmentStatus(environment));
}

function environmentStatus(environment: EnvironmentSummary): DeploymentStatus {
  if (environment.connected) return "ready";
  return "offline";
}
