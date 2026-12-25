import { useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link } from "react-router";
import type { ExecutionPreferences, HarnessAccentColor } from "@opensteer/core";
import {
  companyPath,
  type HarnessAuthKind,
  type HarnessObservedConnection,
  type McpServer,
} from "@opensteer/protocol";
import {
  isDefaultAccount,
  signInExpired,
  updateRequiredWords,
  type AiEngineAccountRow,
  type AiEngineAction,
  type EngineGroup,
  type EngineStatus,
  type EnvironmentSummary,
  type HarnessSummary,
  type HostClient,
  type ThreadPlacementOption,
} from "@opensteer/client/host";
import { Icon } from "../../icon.js";
import { Popover } from "../../popover.js";
import { AccentColorPicker } from "./accent-color-picker.js";
import { AccountModels, ExtraModels, ModelsCard } from "./ai-account-models.js";
import { engineNeedsNotice, EngineVersion, type EngineStepKind } from "./ai-engine-version.js";
import { EngineMark } from "./ai-row.js";
import { McpServersCard } from "./mcp-servers-card.js";
import { UsageWindows } from "./ai-usage.js";

type HarnessCatalog = EnvironmentSummary["harnessCatalogs"][number];

/** One account as the page shows it, in the list and at its own page. */
export interface DescribedAccount {
  readonly actions: readonly AiEngineAction[];
  readonly catalog: HarnessCatalog | undefined;
  readonly engine: EngineGroup | undefined;
  readonly engineName: string;
  /** What tells it apart, after its name: its email, its source, its plan. */
  readonly facts: readonly string[];
  /** "From Acme", when the company gave it. */
  readonly given: string | null;
  readonly placement: ThreadPlacementOption | undefined;
  readonly primary: AiEngineAction | null;
  readonly profile: HarnessSummary;
  readonly row: AiEngineAccountRow;
  /** Whether its source reports how much of the plan is used. */
  readonly metered: boolean;
}

export function authKindLabel(authKind: HarnessAuthKind): string {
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

function BackToAi({ onBack }: { readonly onBack: () => void }) {
  return (
    <button className="ai-back" id="ai-back" onClick={onBack} type="button">
      <Icon name="chevron-left" />
      AI
    </button>
  );
}

/** An engine with no account yet: how to sign in to it, or how to install it. */
export function EngineDetail({
  busy,
  computerName,
  engine,
  id,
  installed,
  onAdd,
  onBack,
  onStep,
  status,
}: {
  readonly busy: boolean;
  readonly computerName: string;
  readonly engine: EngineGroup;
  readonly id: string;
  readonly installed: boolean;
  /** Null where no account can be added here now. */
  readonly onAdd: (() => void) | null;
  readonly onBack: () => void;
  readonly onStep: (kind: EngineStepKind) => void;
  readonly status: EngineStatus;
}) {
  return (
    <div className="ai-detail">
      <BackToAi onBack={onBack} />
      <div className="card ai-detail__card">
        <header className="ai-detail__head">
          <EngineMark driverKind={engine.driverKind} size="large" />
          <div className="ai-detail__who">
            {/* Where focus waits while a step runs: nothing to press, so no ring. */}
            <h1 className="ai-detail__title" data-engine={engine.driverKind} id={id} tabIndex={-1}>
              {engine.engineName}
            </h1>
            <p className="ai-detail__meta">{computerName}</p>
          </div>
        </header>
        {installed && engine.addable ? (
          <SignInStrip
            busy={onAdd === null}
            detail={`Sign in to use ${engine.engineName} here`}
            label="Sign in"
            onSignIn={() => onAdd?.()}
            title="Not signed in"
          />
        ) : null}
        <EngineVersion
          busy={busy}
          hint={null}
          installed={installed}
          onStep={onStep}
          status={status}
        />
      </div>
    </div>
  );
}

/** What an account's page is in the middle of: renaming it, or a question before it goes. */
type AccountEdit =
  | { readonly kind: "confirm-remove" }
  | { readonly kind: "confirm-sign-out"; readonly connectionSlot: string }
  | { readonly kind: "rename"; readonly name: string };

/** A change to this account on its way. */
export type PendingAccountChange = "logout" | "refresh" | "remove" | "rename";

/** One account on a page of its own: who it is, what it waits for, what is left, and its models. */
export function AccountDetail({
  account,
  busy,
  client,
  computerName,
  environment,
  id,
  notes,
  onBack,
  onConfigureModels,
  onError,
  onMakeDefault,
  onRecolor,
  onRefresh,
  onRemove,
  onRename,
  onSignIn,
  onSignInToMcpServer,
  onSignOut,
  onStep,
  onToggleEnabled,
  pending,
  preferences,
  status,
}: {
  readonly account: DescribedAccount;
  /** Another change on this page is on its way. */
  readonly busy: boolean;
  readonly client: HostClient;
  readonly computerName: string;
  readonly environment: EnvironmentSummary;
  readonly id: string;
  /** What else is true of it, such as being left out of background work. */
  readonly notes: readonly string[];
  readonly onBack: () => void;
  readonly onConfigureModels: () => void;
  readonly onError: (message: string) => void;
  readonly onMakeDefault: () => void;
  readonly onRecolor: (color: HarnessAccentColor | null) => void;
  readonly onRefresh: () => void;
  readonly onRemove: () => void;
  readonly onRename: (name: string, onDone: () => void) => void;
  readonly onSignIn: (methodId?: string) => void;
  /** Null where nothing can be signed in to from here. */
  readonly onSignInToMcpServer: ((server: McpServer, onDone: () => void) => void) | null;
  readonly onSignOut: (connectionSlot: string, onDone: () => void) => void;
  readonly onStep: (kind: EngineStepKind) => void;
  readonly onToggleEnabled: () => void;
  readonly pending: PendingAccountChange | null;
  readonly preferences: ExecutionPreferences;
  /** The engine's version; null for a model server, which has none here. */
  readonly status: EngineStatus | null;
}) {
  const { actions, catalog, engine, engineName, facts, placement, primary, profile, row } = account;
  const [edit, setEdit] = useState<AccountEdit | null>(null);
  const [coloring, setColoring] = useState(false);
  const badgeRef = useRef<HTMLButtonElement | null>(null);
  const closeEdit = () => setEdit(null);
  const offers = (action: AiEngineAction["id"]) => actions.some(({ id }) => id === action);
  const changeable = offers("rename");
  const ambient = profile.stateKind === "ambient";
  const connected = (catalog?.connections ?? []).filter(
    (connection) => connection.status === "connected",
  );
  const signOutOf = (connectionSlot: string) => {
    if (ambient) setEdit({ connectionSlot, kind: "confirm-sign-out" });
    else onSignOut(connectionSlot, closeEdit);
  };
  const expired = signInExpired(profile, catalog);
  const meta = [
    row.server || engineName === row.name ? null : engineName,
    ...facts,
    ...notes,
    computerName,
  ].filter((part) => part !== null);

  const run: Partial<Record<AiEngineAction["id"], () => void>> = {
    "add-connection": () => {
      const held = new Set(
        (catalog?.connections ?? []).map((connection) => connection.connectionSlot),
      );
      const next = placement?.setupMethods.find(
        (method) => method.connectionSlot !== undefined && !held.has(method.connectionSlot),
      );
      onSignIn(next?.methodId);
    },
    "make-default": onMakeDefault,
    "refresh-models": onRefresh,
    remove: () => setEdit({ kind: "confirm-remove" }),
    rename: () => setEdit({ kind: "rename", name: profile.name }),
    "sign-in": () => onSignIn(),
    "sign-out": () => {
      const slot = connected.find(({ logoutSupported }) => logoutSupported)?.connectionSlot;
      if (slot) signOutOf(slot);
    },
  };
  const item = (action: AiEngineAction["id"], label?: string): AccountMenuItem[] => {
    const offered = actions.find(({ id }) => id === action);
    const onSelect = run[action];
    // What the page leads with is already a button on it.
    if (!offered || !onSelect || primary?.id === action) return [];
    return [{ danger: offered.danger === true, label: label ?? offered.label, onSelect }];
  };
  const menu = [
    [
      ...item("sign-in"),
      ...item("add-connection"),
      ...item("refresh-models"),
      ...item("rename"),
      ...(changeable
        ? [{ danger: false, label: "Change color", onSelect: () => setColoring(true) }]
        : []),
      ...item("make-default"),
    ],
    // Each of several sign-ins has its own Sign out beside it.
    [...(connected.length > 1 ? [] : item("sign-out")), ...item("remove", "Remove account")],
  ].filter((group) => group.length > 0);

  const version =
    engine && status ? (
      <EngineVersion
        busy={busy}
        hint={
          catalog?.status === "ready" && (catalog.updateRequiredModels?.length ?? 0) > 0
            ? updateRequiredWords(engineName, catalog.updateRequiredModels)
            : null
        }
        installed={engine.unavailableReason === null}
        onStep={onStep}
        // Why it can't run here is already said above.
        status={status.detail === engine.unavailableReason ? { ...status, detail: null } : status}
      />
    ) : null;
  const versionFirst = status !== null && engineNeedsNotice(status);

  const sizes = offers("models") ? (
    <button
      className={`btn btn--small${primary?.id === "models" ? " btn--primary" : ""}`}
      onClick={onConfigureModels}
      type="button"
    >
      {primary?.id === "models" ? primary.label : "Context sizes"}
    </button>
  ) : null;

  return (
    <div className="ai-detail">
      <BackToAi onBack={onBack} />
      <div className="card ai-detail__card">
        <header className="ai-detail__head">
          <span className="ai-detail__mark">
            <EngineMark driverKind={profile.driverKind} server={row.server} size="large" />
            {changeable ? (
              <button
                aria-expanded={coloring}
                aria-haspopup="menu"
                aria-label="Change color"
                className="ai-detail__color"
                data-accent={profile.accentColor ?? undefined}
                disabled={busy}
                onClick={() => setColoring((open) => !open)}
                ref={badgeRef}
                title="Change color"
                type="button"
              />
            ) : null}
          </span>
          {coloring && badgeRef.current ? (
            <Popover
              anchor={badgeRef.current}
              below
              className="popover--accent"
              label="Color"
              onClose={() => setColoring(false)}
            >
              <AccentColorPicker
                menu
                onChange={(color) => {
                  setColoring(false);
                  onRecolor(color);
                }}
                value={profile.accentColor ?? null}
              />
            </Popover>
          ) : null}
          <div className="ai-detail__who">
            {edit?.kind === "rename" ? (
              <RenameForm
                busy={busy}
                name={edit.name}
                onCancel={closeEdit}
                onChange={(name) => setEdit({ ...edit, name })}
                onSave={() => onRename(edit.name, closeEdit)}
                saving={pending === "rename"}
              />
            ) : (
              <div className="ai-detail__name">
                {/* Where focus waits while a step runs: nothing to press, so no ring. */}
                <h1
                  className="ai-detail__title"
                  data-engine={row.server ? undefined : profile.driverKind}
                  id={id}
                  tabIndex={-1}
                  title={row.name}
                >
                  {row.name}
                </h1>
                {(engine?.profiles.length ?? 0) > 1 && isDefaultAccount(profile) ? (
                  <span className="ai-pill">Default</span>
                ) : null}
              </div>
            )}
            <p className="ai-detail__meta">
              {account.given ? (
                <>
                  <Link to={companyPath}>{account.given}</Link>
                  {meta.length > 0 ? " · " : null}
                </>
              ) : null}
              {meta.join(" · ")}
            </p>
          </div>
          <div className="ai-detail__controls">
            <AccountMenu disabled={busy} groups={menu} label={`More actions for ${row.name}`} />
            {offers("toggle-enabled") ? (
              <label className="settings-switch-target">
                <input
                  aria-disabled={busy || undefined}
                  aria-label={`Use ${row.name}`}
                  checked={profile.enabled}
                  className="switch"
                  onChange={() => {
                    if (!busy) onToggleEnabled();
                  }}
                  role="switch"
                  type="checkbox"
                />
              </label>
            ) : null}
          </div>
        </header>
        {edit?.kind === "confirm-remove" ? (
          <ConfirmStrip
            busy={busy}
            label={pending === "remove" ? "Removing…" : "Remove"}
            onCancel={closeEdit}
            onConfirm={onRemove}
          >
            {ambient
              ? `Remove this account from ${computerName}? The ${engineName} CLI there stays signed in.`
              : `Remove this account from ${computerName}? Its sign-in is deleted.`}{" "}
            An account an active task is using can’t be removed.
          </ConfirmStrip>
        ) : edit?.kind === "confirm-sign-out" ? (
          <ConfirmStrip
            busy={busy}
            label={pending === "logout" ? "Signing out…" : "Sign out"}
            onCancel={closeEdit}
            onConfirm={() => onSignOut(edit.connectionSlot, closeEdit)}
          >
            This signs the {engineName} CLI on {computerName} out too.
          </ConfirmStrip>
        ) : null}
        {primary?.id === "sign-in" ? (
          <SignInStrip
            busy={busy}
            detail={
              expired
                ? "Sign in again to keep running tasks with this account"
                : `Sign in to use ${engineName} here`
            }
            label={primary.label}
            onSignIn={() => onSignIn()}
            title={expired ? "Sign-in expired" : "Not signed in"}
          />
        ) : row.status ? (
          <div className={`ai-strip${row.status.tone === "bad" ? " ai-strip--bad" : ""}`}>
            <div className="ai-strip__line">
              <p className="ai-strip__words">{row.status.detail}</p>
              {primary?.id === "refresh-models" ? (
                <button
                  className="btn btn--small"
                  disabled={busy}
                  onClick={onRefresh}
                  type="button"
                >
                  {pending === "refresh" ? "Checking…" : primary.label}
                </button>
              ) : null}
            </div>
          </div>
        ) : null}
        {versionFirst ? version : null}
        {row.status === null || connected.length > 1 ? (
          <Connections
            busy={busy}
            connections={connected}
            metered={account.metered}
            onSignOut={offers("sign-out") ? signOutOf : null}
          />
        ) : null}
        <SignedOutBackends account={account} busy={busy} onSignIn={onSignIn} />
        {versionFirst ? null : version}
      </div>
      {catalog?.status === "ready" && profile.enabled && placement ? (
        <AccountModels
          actions={sizes}
          catalog={catalog}
          client={client}
          onError={onError}
          onRefresh={offers("refresh-models") && !busy ? onRefresh : null}
          placement={placement}
          preferences={preferences}
          refreshing={pending === "refresh"}
        />
      ) : sizes ? (
        <ModelsCard actions={sizes} />
      ) : null}
      {changeable &&
      profile.refused === undefined &&
      client.getSnapshot().messageExecutionAvailable ? (
        <ExtraModels account={profile} client={client} />
      ) : null}
      {catalog?.status === "ready" ? (
        <McpServersCard
          account={profile}
          client={client}
          engineName={engineName}
          environment={environment}
          onError={onError}
          onSignIn={onSignInToMcpServer}
        />
      ) : null}
    </div>
  );
}

/** Nothing runs on this account until the person signs in. */
function SignInStrip({
  busy,
  detail,
  label,
  onSignIn,
  title,
}: {
  readonly busy: boolean;
  readonly detail: string;
  readonly label: string;
  readonly onSignIn: () => void;
  readonly title: string;
}) {
  return (
    <div className="ai-strip ai-strip--amber">
      <div className="ai-strip__line">
        <p className="ai-strip__words">
          <strong>{title}</strong> · {detail}
        </p>
        <button
          className="btn btn--small ai-attend"
          disabled={busy}
          onClick={onSignIn}
          type="button"
        >
          {label}
        </button>
      </div>
    </div>
  );
}

/** What is left of the plan; with several sign-ins, each with its own. */
function Connections({
  busy,
  connections,
  metered,
  onSignOut,
}: {
  readonly busy: boolean;
  readonly connections: readonly HarnessObservedConnection[];
  readonly metered: boolean;
  /** Null where none of them can be signed out from here. */
  readonly onSignOut: ((connectionSlot: string) => void) | null;
}) {
  const [only] = connections;
  if (connections.length === 1 && only)
    // The page's head already says who it is, and its menu signs it out.
    return metered ? <UsageWindows connection={only} /> : null;
  return connections.map((connection) => (
    <div className="ai-strip" key={connection.connectionSlot}>
      <div className="ai-strip__line">
        <p className="ai-strip__words">
          <strong>{connection.accountLabel ?? connection.label}</strong>
          {connection.billingLabel || connection.authKind
            ? ` · ${connection.billingLabel ?? authKindLabel(connection.authKind!)}`
            : null}
        </p>
        {connection.logoutSupported && onSignOut ? (
          <button
            className="btn btn--ghost btn--small"
            disabled={busy}
            onClick={() => onSignOut(connection.connectionSlot)}
            type="button"
          >
            Sign out
          </button>
        ) : null}
      </div>
      {metered ? <UsageWindows connection={connection} /> : null}
    </div>
  ));
}

/** The backends of this engine that are signed out on their own, such as one of fx's. */
function SignedOutBackends({
  account: { catalog, placement, profile },
  busy,
  onSignIn,
}: {
  readonly account: DescribedAccount;
  readonly busy: boolean;
  readonly onSignIn: (methodId: string) => void;
}) {
  const backends = (
    catalog && "subProviders" in catalog ? (catalog.subProviders ?? []) : []
  ).filter(({ unavailableReason }) => unavailableReason !== undefined);
  return backends.map((backend) => {
    const method = placement?.setupMethods.find(
      ({ methodId }) => methodId === backend.setupMethodId,
    );
    return (
      <div className="ai-strip" key={backend.id}>
        <div className="ai-strip__line">
          <p className="ai-strip__words">
            <strong>{backend.label}</strong> · {backend.unavailableReason}
          </p>
          {method && placement?.harnessAuthenticationAllowed && profile.refused === undefined ? (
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
        </div>
      </div>
    );
  });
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

/** A question asked under the account it is about, before something is taken away. */
function ConfirmStrip({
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
    <div aria-label="Confirm" className="ai-strip ai-strip--confirm" role="group">
      <div className="ai-strip__line">
        <p className="ai-strip__words">{children}</p>
        <span className="ai-strip__actions">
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
    </div>
  );
}

interface AccountMenuItem {
  readonly danger: boolean;
  readonly label: string;
  readonly onSelect: () => void;
}

/** Everything done to an account once in a while, what takes it away last. */
function AccountMenu({
  disabled,
  groups,
  label,
}: {
  readonly disabled: boolean;
  readonly groups: readonly (readonly AccountMenuItem[])[];
  readonly label: string;
}) {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  if (groups.length === 0) return null;
  return (
    <>
      <button
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={label}
        className="icon-btn icon-btn--small"
        disabled={disabled}
        onClick={() => setOpen((value) => !value)}
        ref={anchorRef}
        type="button"
      >
        <Icon name="more" />
      </button>
      {open && anchorRef.current ? (
        <Popover
          align="end"
          anchor={anchorRef.current}
          below
          className="settings-row-menu"
          label={label}
          onClose={() => setOpen(false)}
        >
          {groups.map((items, index) => (
            <div className="picker__section" key={index} role="group">
              {items.map((item) => (
                <button
                  className={`picker__row${item.danger ? " picker__row--danger" : ""}`}
                  key={item.label}
                  onClick={() => {
                    setOpen(false);
                    item.onSelect();
                  }}
                  role="menuitem"
                  type="button"
                >
                  <span className="picker__label-stack">
                    <span className="picker__label">{item.label}</span>
                  </span>
                </button>
              ))}
            </div>
          ))}
        </Popover>
      ) : null}
    </>
  );
}
