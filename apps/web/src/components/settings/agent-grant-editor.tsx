import { useState, type ReactNode } from "react";
import { Link, useInRouterContext } from "react-router";
import {
  agentGrantDevicesView,
  agentWords,
  agentSentence,
  connectionModeDescriptions,
  type ConnectionModeDescription,
  connectionAccessModeOptions,
  type AccessModeOption,
  draftNewProfileHome,
  draftSharedProfiles,
  profileTint,
  type AgentGrantDraft,
  type BrowserOptions,
  type GrantAppRow,
  type GrantDeviceView,
  type GrantLevel,
  type GrantLevelRow,
  type GrantRemovedRow,
  type GrantSwitchRow,
  type HostClient,
  type HostSnapshot,
  type SentencePart,
} from "@opensteer/client/host";
import {
  useAgentAppOptions,
  useAgentPluginOptions,
  useHostSelector,
  type AgentOptionsRead,
} from "@opensteer/client/react";
import type { ChatGrantShape, ThreadAccessMode } from "@opensteer/core";
import { computerIcon } from "../computers/device-art.js";
import { devicesRoute } from "../devices/device-routes.js";
import { Icon, type IconName } from "../icon.js";
import { IntegrationIcon } from "../integration-icon.js";
import { ProfileAvatar } from "../workspace/identity.js";
import { SentenceText } from "../../ui/address-text.js";

const devicesPath = devicesRoute;
/** A device lists its apps whole up to this many; past it, a search and Show all. */
const appsShownAtOnce = 8;
const selectMachines = (snapshot: HostSnapshot) => snapshot.machines;

/** One status word, one dot, as Devices draws it. */
const toneDots: Readonly<Record<GrantDeviceView["status"]["tone"], string>> = {
  online: "ok",
  asleep: "warn",
  attention: "warn",
  waiting: "busy",
  offline: "muted",
};

/**
 * What a connected agent can use: everything, or what the person chooses, device by device,
 * then their accounts and Tasks. Consent and an agent's page draw this same
 * editor; each device opens in place, and turning on everything on a device (or all its apps)
 * stands one line in for what it covers, which stays chosen underneath.
 */
export function AgentGrantEditor({
  agent,
  browser,
  client,
  disabled,
  draft,
  home,
  onChange,
  chat,
}: {
  /** Its name (a `{ name }`), or Opensteer's words for an agent with none. */
  readonly agent: SentencePart;
  readonly browser: BrowserOptions;
  readonly client: HostClient;
  readonly disabled: boolean;
  readonly draft: AgentGrantDraft;
  readonly home: string;
  readonly onChange: (draft: AgentGrantDraft) => void;
  /** A chat's grant as the Home says it may be: only that is offered, and Tasks stays on. */
  readonly chat?: ChatGrantShape | undefined;
}) {
  const selected = draft.scope === "selected";
  const machines = useHostSelector(client, selectMachines);
  const apps = useAgentAppOptions(
    client,
    selected && (chat === undefined || chat.resources.includes("computer-app")),
  );
  const plugins = useAgentPluginOptions(
    client,
    selected && (chat === undefined || chat.resources.includes("plugin")),
  );
  const view = agentGrantDevicesView({
    draft,
    machines,
    browser,
    apps: apps.status === "ready" ? apps.data : null,
    plugins: plugins.status === "ready" ? plugins.data : null,
    chat,
  });
  // The devices the person opened; until they open or close one, the view's own choice.
  const [opened, setOpened] = useState<ReadonlySet<string> | null>(null);
  const open = opened ?? new Set(view.defaultOpen);
  const toggleOpen = (id: string) => {
    const next = new Set(open);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setOpened(next);
  };
  const names = { profiles: browser.profiles.map(({ id, name }) => ({ id, name })) };
  const shared = draftSharedProfiles(draft, names);
  const newHome = draftNewProfileHome(draft, browser);
  const set = (next: AgentGrantDraft) => onChange(next);
  return (
    <>
      <fieldset className="settings-group agent-grant__part" disabled={disabled}>
        <legend className="settings-group__title">{agentWords("consent.scope.title")}</legend>
        <div className="card">
          <Choice
            checked={selected}
            detail={agentWords("consent.scope.selected.detail")}
            label={agentWords("consent.scope.selected.label")}
            name="agent-grant-scope"
            onSelect={() => onChange({ ...draft, scope: "selected" })}
            value="selected"
          />
          {chat !== undefined && !chat.everything ? null : (
            <Choice
              checked={draft.scope === "everything"}
              detail={agentWords("consent.scope.everything.detail")}
              label={agentWords("consent.scope.everything.label")}
              name="agent-grant-scope"
              onSelect={() => onChange({ ...draft, scope: "everything" })}
              value="everything"
            />
          )}
        </div>
        {selected ? <p className="agent-grant__summary">{view.summary}</p> : null}
      </fieldset>
      {selected ? (
        <div
          aria-label={agentWords("consent.scope.selected.label")}
          className="agent-grant agent-grant__part"
          role="group"
        >
          {view.devices.length || view.removed.length || view.browserHint ? (
            <GrantGroup
              caption={agentWords("grant.devices.caption")}
              id="agent-grant-devices"
              note={
                // What sharing a profile or an app gives, said once for every device.
                <>
                  {view.devices.some((device) => device.profiles) ? (
                    <SentenceText
                      parts={agentSentence("consent.browser.pickerFooter", { agent })}
                    />
                  ) : null}
                  {view.devices.some((device) => device.apps?.rows?.length) ? (
                    <>
                      {" "}
                      <SentenceText parts={agentSentence("consent.apps.footer", { agent })} />
                    </>
                  ) : null}
                </>
              }
              title={agentWords("grant.devices.title")}
            >
              {view.browserHint ? <EmptyChoice title={view.browserHint} framed /> : null}
              <div className="card agent-grant__devices">
                {view.devices.map((device) => (
                  <DeviceBlock
                    apps={apps}
                    device={device}
                    disabled={disabled}
                    key={device.id}
                    onChange={set}
                    onToggle={() => toggleOpen(device.id)}
                    open={open.has(device.id)}
                  />
                ))}
                {view.removed.map((row) => (
                  <RemovedRow disabled={disabled} key={row.key} onChange={set} row={row} />
                ))}
              </div>
            </GrantGroup>
          ) : null}
          {view.unplaced ? (
            <GrantGroup
              caption={agentWords("grant.unplaced.caption")}
              id="agent-grant-unplaced"
              title={agentWords("grant.unplaced.title")}
            >
              <div className="card">
                {view.unplaced.profiles.map((row) => (
                  <SwitchRow
                    disabled={disabled}
                    glyph={<ProfileGlyph id={row.key} name={row.label} />}
                    key={row.key}
                    onChange={set}
                    row={row}
                  />
                ))}
                {view.unplaced.data.map((row) => (
                  <LevelRow disabled={disabled} key={row.key} onChange={set} row={row} />
                ))}
              </div>
            </GrantGroup>
          ) : null}
          {view.offersAccounts ? (
            <GrantGroup
              caption={agentWords("grant.accounts.caption")}
              id="agent-grant-accounts"
              note={
                view.accounts?.length
                  ? `${agentWords("consent.plugins.footer")}${
                      view.accountsMore ? ` ${agentWords("consent.plugins.more")}` : ""
                    }`
                  : null
              }
              title={agentWords("grant.accounts.title")}
            >
              <div className="card">
                <ReadState read={plugins}>
                  {() =>
                    view.accounts === null ? (
                      // The plugin engine is starting: its plugins are listed once it says.
                      <p className="card__row agent-grant__quiet" role="status">
                        {agentWords("common.loading")}
                      </p>
                    ) : view.accounts.length === 0 ? (
                      <p className="card__row agent-grant__quiet">
                        {agentWords("grant.accounts.none")}
                      </p>
                    ) : (
                      view.accounts.map((row) => (
                        <LevelRow disabled={disabled} key={row.key} onChange={set} row={row} />
                      ))
                    )
                  }
                </ReadState>
              </div>
            </GrantGroup>
          ) : null}
          <GrantGroup id="agent-grant-tasks-group" title={agentWords("grant.tasks.title")}>
            <div className="card">
              <div className="card__row">
                <Glyph icon="list" />
                <span className="card__row-body">
                  <span className="card__row-title" id="agent-grant-tasks">
                    {agentWords("consent.tasks.title")}
                  </span>
                  <span className="card__row-detail" id="agent-grant-tasks-detail">
                    {chat
                      ? agentWords("chat.grant.tasks")
                      : agentWords("consent.tasks.detail", { home })}
                  </span>
                </span>
                <span className="card__row-actions">
                  <input
                    aria-describedby="agent-grant-tasks-detail"
                    aria-labelledby="agent-grant-tasks"
                    checked={draft.tasks}
                    className="switch"
                    disabled={disabled || chat !== undefined}
                    onChange={(event) => onChange({ ...draft, tasks: event.currentTarget.checked })}
                    role="switch"
                    type="checkbox"
                  />
                </span>
              </div>
            </div>
            {/* The warning belongs to choosing Tasks: a chat holds it always, so it is not said. */}
            {draft.tasks && chat === undefined ? (
              <p className="settings-footnote agent-grant__warning" role="note">
                {agentWords("consent.tasks.warning", { home })}
              </p>
            ) : null}
          </GrantGroup>
          {shared.length > 0 ? (
            <p className="settings-footnote agent-grant__caution" role="note">
              <SentenceText
                parts={agentSentence(
                  "consent.browser.shareWarning",
                  { agent },
                  { profile: shared.join(", ") },
                )}
              />
            </p>
          ) : null}
          {draft.newProfile !== null && newHome?.online === false ? (
            <p className="settings-footnote">
              <SentenceText
                parts={agentSentence(
                  "consent.edge.noDeviceOnline",
                  { agent },
                  { device: newHome.name },
                )}
              />
            </p>
          ) : null}
          {draft.tasks || draft.resources.length > 0 || draft.newProfile ? null : (
            <p className="settings-footnote">
              <SentenceText parts={agentSentence("consent.scope.nothingChosen", { agent })} />
            </p>
          )}
        </div>
      ) : null}
    </>
  );
}

/** A titled group of the editor: its title, one line on what it is, its card, a note. */
function GrantGroup({
  caption,
  children,
  id,
  note = null,
  title,
}: {
  readonly caption?: string;
  readonly children: ReactNode;
  readonly id: string;
  readonly note?: ReactNode;
  readonly title: string;
}) {
  return (
    <section aria-labelledby={id} className="settings-group agent-grant__group">
      <h2 className="settings-group__title" id={id}>
        {title}
      </h2>
      {caption ? <p className="settings-group__caption">{caption}</p> : null}
      {children}
      {note ? <p className="settings-footnote">{note}</p> : null}
    </section>
  );
}

/** One device: its row, which opens what the agent may use on it in place. */
function DeviceBlock({
  apps,
  device,
  disabled,
  onChange,
  onToggle,
  open,
}: {
  readonly apps: AgentOptionsRead<unknown>;
  readonly device: GrantDeviceView;
  readonly disabled: boolean;
  readonly onChange: (draft: AgentGrantDraft) => void;
  readonly onToggle: () => void;
  readonly open: boolean;
}) {
  const bodyId = `agent-grant-device-${device.id}`;
  const away = device.status.tone === "offline";
  return (
    <div className="agent-grant__device" data-open={open || undefined}>
      <button
        aria-controls={bodyId}
        aria-expanded={open}
        aria-label={agentWords("grant.devices.open", { device: device.name })}
        className={`card__row devices-row agent-grant__device-head${away ? " devices-row--away" : ""}`}
        onClick={onToggle}
        type="button"
      >
        <span aria-hidden className="devices-row__glyph">
          <Icon name={computerIcon(device.glyph)} />
        </span>
        <span className="card__row-body">
          <span className="card__row-title devices-row__title">
            <span className="devices-row__name">{device.name}</span>
          </span>
          <span className="card__row-detail devices-row__status">
            <span
              aria-hidden
              className={`status-dot status-dot--${toneDots[device.status.tone]}`}
            />
            {device.status.label}
          </span>
          {/* On a narrow screen what it shares goes under its status, not beside it. */}
          {device.line ? (
            <span className="card__row-detail agent-grant__device-line--under">{device.line}</span>
          ) : null}
        </span>
        {device.line ? <span className="agent-grant__device-line">{device.line}</span> : null}
        <Icon className="devices-row__chevron agent-grant__chevron" name="chevron-down" />
      </button>
      {open ? (
        <div className="agent-grant__device-body" id={bodyId}>
          {device.master ? (
            <div className="card agent-grant__master">
              <SwitchRow disabled={disabled} onChange={onChange} row={device.master} />
            </div>
          ) : null}
          {device.covered ? (
            <CoveredLine detail={agentWords("grant.device.stillNeeds")} text={device.covered} />
          ) : (
            <DeviceThings apps={apps} device={device} disabled={disabled} onChange={onChange} />
          )}
        </div>
      ) : null}
    </div>
  );
}

/** What is on a device, one group each: profiles, apps, its screen, its data. */
function DeviceThings({
  apps,
  device,
  disabled,
  onChange,
}: {
  readonly apps: AgentOptionsRead<unknown>;
  readonly device: GrantDeviceView;
  readonly disabled: boolean;
  readonly onChange: (draft: AgentGrantDraft) => void;
}) {
  const [query, setQuery] = useState("");
  const [showAll, setShowAll] = useState(false);
  const appRows = device.apps?.rows ?? null;
  const searchable = appRows !== null && appRows.length > appsShownAtOnce;
  const matching =
    appRows === null
      ? []
      : query.trim()
        ? appRows.filter((row) =>
            row.label.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()),
          )
        : appRows;
  // Past the first few, an app shows once it is chosen, searched for, or all are shown.
  const shownApps =
    !searchable || showAll || query.trim()
      ? matching
      : matching.filter((row, index) => index < appsShownAtOnce || row.on);
  const hidden = matching.length - shownApps.length;
  const { profiles } = device;
  return (
    <>
      {profiles ? (
        <SubGroup
          caption={agentWords("grant.profiles.caption")}
          id={`${device.id}-profiles`}
          title={agentWords("grant.profiles.title")}
        >
          <div className="card">
            {profiles.newProfile ? (
              <SwitchRow
                badge={profiles.newProfile.badge}
                disabled={disabled}
                glyph={<Glyph icon="plus" />}
                onChange={onChange}
                row={profiles.newProfile}
              />
            ) : null}
            {profiles.rows.map((row) => (
              <SwitchRow
                disabled={disabled}
                glyph={<ProfileGlyph id={row.key} name={row.label} />}
                key={row.key}
                onChange={onChange}
                row={row}
              />
            ))}
            {profiles.guest ? (
              <SwitchRow
                disabled={disabled}
                glyph={<ProfileGlyph guest />}
                onChange={onChange}
                row={profiles.guest}
              />
            ) : null}
          </div>
        </SubGroup>
      ) : null}
      {device.apps ? (
        <SubGroup
          caption={agentWords("grant.apps.caption")}
          id={`${device.id}-apps`}
          note={device.apps.automatic}
          title={agentWords("grant.apps.title")}
        >
          {searchable && !device.apps.covered ? (
            <label className="computer-use__search agent-grant__search">
              <Icon name="search" />
              <input
                aria-label={agentWords("grant.apps.search", { count: appRows.length })}
                autoComplete="off"
                onChange={(event) => setQuery(event.target.value)}
                placeholder={agentWords("grant.apps.search", { count: appRows.length })}
                type="search"
                value={query}
              />
            </label>
          ) : null}
          <div className="card">
            {device.apps.all ? (
              <SwitchRow
                disabled={disabled}
                glyph={<Glyph icon="app" />}
                onChange={onChange}
                row={device.apps.all}
              />
            ) : null}
            {device.apps.covered ? (
              <CoveredLine row text={device.apps.covered} />
            ) : (
              <ReadState read={apps}>
                {() =>
                  appRows?.length === 0 ? (
                    <EmptyChoice title={agentWords("grant.apps.none")} />
                  ) : (
                    <>
                      {shownApps.map((row) => (
                        <AppRow disabled={disabled} key={row.key} onChange={onChange} row={row} />
                      ))}
                      {query.trim() && matching.length === 0 ? (
                        <p className="card__row agent-grant__quiet">
                          {agentWords("grant.apps.noMatch", { query: query.trim() })}
                        </p>
                      ) : null}
                      {hidden > 0 ? (
                        <button
                          className="card__row agent-grant__more"
                          onClick={() => setShowAll(true)}
                          type="button"
                        >
                          {agentWords("grant.apps.showAll", { count: appRows?.length ?? 0 })}
                          <Icon name="chevron-down" />
                        </button>
                      ) : null}
                    </>
                  )
                }
              </ReadState>
            )}
          </div>
        </SubGroup>
      ) : null}
      {device.screens.length ? (
        <SubGroup
          caption={agentWords("grant.screens.caption")}
          id={`${device.id}-screens`}
          title={agentWords("grant.screens.title")}
        >
          <div className="card">
            {device.screens.map((row) => (
              <AppRow disabled={disabled} key={row.key} onChange={onChange} row={row} />
            ))}
          </div>
        </SubGroup>
      ) : null}
      {device.data.length ? (
        <SubGroup
          caption={agentWords("grant.data.caption")}
          id={`${device.id}-data`}
          title={agentWords("grant.data.title")}
        >
          <div className="card">
            {device.data.map((row) => (
              <LevelRow disabled={disabled} key={row.key} onChange={onChange} row={row} />
            ))}
          </div>
        </SubGroup>
      ) : null}
    </>
  );
}

function SubGroup({
  caption,
  children,
  id,
  note = null,
  title,
}: {
  readonly caption: string;
  readonly children: ReactNode;
  readonly id: string;
  readonly note?: ReactNode;
  readonly title: string;
}) {
  const headingId = `agent-grant-${id}`;
  return (
    <section aria-labelledby={headingId} className="agent-grant__sub">
      <h3 className="agent-grant__sub-title" id={headingId}>
        {title}
      </h3>
      <p className="settings-group__caption">{caption}</p>
      {children}
      {note ? <p className="settings-footnote">{note}</p> : null}
    </section>
  );
}

/** Everything under a covering choice, said once in place of its rows. */
function CoveredLine({
  detail,
  row = false,
  text,
}: {
  readonly detail?: string;
  /** Drawn as a row of the card it stands in, rather than under one. */
  readonly row?: boolean;
  readonly text: string;
}) {
  return (
    <p className={row ? "card__row agent-grant__covered" : "agent-grant__covered"} role="note">
      <Icon name="check-circle" />
      <span>
        {text}
        {detail ? <span className="agent-grant__covered-detail"> {detail}</span> : null}
      </span>
    </p>
  );
}

function Glyph({ icon }: { readonly icon: IconName }) {
  return (
    <span aria-hidden className="card__row-glyph">
      <Icon name={icon} />
    </span>
  );
}

/** A profile drawn as the product draws it everywhere: its initial on its tint, or Guest's ring. */
function ProfileGlyph(
  props: { readonly guest: true } | { readonly id: string; readonly name: string },
) {
  return (
    <span aria-hidden className="card__row-glyph browser-profile-settings__avatar">
      <ProfileAvatar
        identity={
          "guest" in props
            ? { kind: "guest", name: "Guest" }
            : {
                kind: "profile",
                profileId: props.id,
                name: props.name,
                initial: Array.from(props.name.trim())[0]?.toLocaleUpperCase() ?? "?",
                tint: profileTint(props.id),
                available: true,
              }
        }
        size={26}
      />
    </span>
  );
}

/** One thing shared or not: its name, what it is, one switch. */
function SwitchRow({
  badge = null,
  disabled,
  glyph = null,
  onChange,
  row,
}: {
  /** A word beside its name, such as Recommended. */
  readonly badge?: string | null;
  readonly disabled: boolean;
  readonly glyph?: ReactNode;
  readonly onChange: (draft: AgentGrantDraft) => void;
  readonly row: GrantSwitchRow;
}) {
  const id = `agent-grant-row-${row.key}`;
  return (
    <label className="card__row agent-grant__row">
      {glyph}
      <span className="card__row-body">
        <span className="card__row-title">
          <span id={id}>{row.label}</span>
          {badge ? <span className="chip chip--accent">{badge}</span> : null}
        </span>
        {row.detail ? (
          <span className="card__row-detail agent-grant__detail" id={`${id}-detail`}>
            {row.detail}
          </span>
        ) : null}
      </span>
      <span className="card__row-actions">
        <input
          aria-describedby={row.detail ? `${id}-detail` : undefined}
          aria-label={row.label}
          checked={row.on}
          className="switch"
          disabled={disabled}
          onChange={(event) => onChange(row.set(event.currentTarget.checked))}
          role="switch"
          type="checkbox"
        />
      </span>
    </label>
  );
}

function AppRow({
  disabled,
  onChange,
  row,
}: {
  readonly disabled: boolean;
  readonly onChange: (draft: AgentGrantDraft) => void;
  readonly row: GrantAppRow;
}) {
  return (
    <SwitchRow
      disabled={disabled}
      glyph={
        row.iconPng ? (
          <span aria-hidden className="intg-icon intg-icon--mark">
            <img alt="" decoding="async" src={`data:image/png;base64,${row.iconPng}`} />
          </span>
        ) : (
          <Glyph icon={row.phone ? "phone" : "app"} />
        )
      }
      onChange={onChange}
      row={row}
    />
  );
}

/**
 * A plugin, data account or local server: one switch for shared or not (at the widest level its
 * owner allows), and, while shared, how far as a quiet choice beside it where both levels apply.
 */
function LevelRow({
  disabled,
  onChange,
  row,
}: {
  readonly disabled: boolean;
  readonly onChange: (draft: AgentGrantDraft) => void;
  readonly row: GrantLevelRow;
}) {
  const id = `agent-grant-row-${row.key}`;
  return (
    <>
      <div className="card__row agent-grant__row">
        {row.mark ? (
          <IntegrationIcon id={row.mark.id} name={row.label} />
        ) : (
          <Glyph icon={row.key.startsWith("app_server_") ? "server" : "table"} />
        )}
        <span className="card__row-body">
          <span className="card__row-title" id={id}>
            {row.label}
          </span>
          {row.detail ? <span className="card__row-detail">{row.detail}</span> : null}
        </span>
        <span className="card__row-actions">
          {row.on && row.levels.length > 1 && row.level ? (
            <select
              aria-label={agentWords("grant.level.label", { thing: row.label })}
              className="agent-grant__level"
              disabled={disabled}
              onChange={(event) => onChange(row.setLevel(event.currentTarget.value as GrantLevel))}
              value={row.level}
            >
              <option value="read">{agentWords("consent.plugins.read")}</option>
              <option value="read-write">{agentWords("consent.plugins.readWrite")}</option>
            </select>
          ) : null}
          <input
            aria-label={row.label}
            checked={row.on}
            className="switch"
            disabled={disabled}
            onChange={(event) => onChange(row.set(event.currentTarget.checked))}
            role="switch"
            type="checkbox"
          />
        </span>
      </div>
      {row.accounts?.map((account) => (
        <div className="card__row agent-grant__row" key={account.id}>
          <span className="card__row-body">
            <span className="card__row-title">{account.label}</span>
          </span>
          <select
            className="agent-grant__level"
            disabled={disabled}
            aria-label={agentWords("grant.level.label", { thing: account.label })}
            value={account.value}
            onChange={(e) => onChange(account.set(e.currentTarget.value as typeof account.value))}
          >
            {account.choices.map((choice) => (
              <option key={choice.value} value={choice.value}>
                {choice.label}
              </option>
            ))}
          </select>
        </div>
      ))}
      {row.resetAccounts ? (
        <div className="card__row">
          <button
            type="button"
            className="btn btn--small"
            disabled={disabled}
            onClick={() => onChange(row.resetAccounts!())}
          >
            Include current and future accounts
          </button>
        </div>
      ) : null}
    </>
  );
}

/** A covering choice on a device that is gone: why it gives nothing, and Take off. */
function RemovedRow({
  disabled,
  onChange,
  row,
}: {
  readonly disabled: boolean;
  readonly onChange: (draft: AgentGrantDraft) => void;
  readonly row: GrantRemovedRow;
}) {
  return (
    <div className="card__row devices-row agent-grant__removed">
      <span aria-hidden className="devices-row__glyph">
        <Icon name="alert-circle" />
      </span>
      <span className="card__row-body">
        <span className="card__row-title">{row.label}</span>
        <span className="card__row-detail">{row.detail}</span>
      </span>
      <span className="card__row-actions">
        <button
          aria-label={`${agentWords("grant.removed.action")}: ${row.label}`}
          className="btn btn--small"
          disabled={disabled}
          onClick={() => onChange(row.remove())}
          type="button"
        >
          {agentWords("grant.removed.action")}
        </button>
      </span>
    </div>
  );
}

/** A mode's words, with a name from outside drawn as a name. */
function sentenceOrWords(description: ConnectionModeDescription): ReactNode {
  return typeof description === "string" ? description : <SentenceText parts={description} />;
}

/** The safety modes a connection may hold, in the words its mode is chosen by. */
export function ConnectionModeChoices({
  descriptions = connectionModeDescriptions,
  disabled,
  mode,
  onChange,
  options = connectionAccessModeOptions("agent"),
  showSettingsNote,
}: {
  /** What each mode means for this connection (a chat for anyone has its own). */
  readonly descriptions?: Readonly<Record<ThreadAccessMode, ConnectionModeDescription>>;
  /** The modes it may hold: a connected agent's three unless a chat's four are given. */
  readonly options?: readonly AccessModeOption[];
  readonly disabled: boolean;
  readonly mode: ThreadAccessMode;
  readonly onChange: (mode: ThreadAccessMode) => void;
  readonly showSettingsNote: boolean;
}) {
  return (
    <fieldset className="settings-group agent-grant__part" disabled={disabled}>
      <legend className="settings-group__title">{agentWords("consent.safety.title")}</legend>
      <div className="card">
        {options.map((option) => (
          <Choice
            checked={mode === option.mode}
            detail={sentenceOrWords(descriptions[option.mode])}
            key={option.mode}
            label={option.label}
            name="agent-consent-mode"
            onSelect={() => onChange(option.mode)}
            value={option.mode}
          />
        ))}
      </div>
      {showSettingsNote && mode !== "full-access" ? (
        <p className="settings-footnote">{agentWords("consent.scope.everything.settingsNote")}</p>
      ) : null}
    </fieldset>
  );
}

function Choice({
  checked,
  detail,
  label,
  name,
  onSelect,
  value,
}: {
  readonly checked: boolean;
  readonly detail: ReactNode;
  readonly label: string;
  readonly name: string;
  readonly onSelect: () => void;
  readonly value: string;
}) {
  return (
    <label className="card__row agent-consent__mode">
      <input checked={checked} name={name} onChange={onSelect} type="radio" value={value} />
      <span className="card__row-body">
        <span className="card__row-title">{label}</span>
        <span className="card__row-detail">{detail}</span>
      </span>
    </label>
  );
}

function EmptyChoice({
  detail,
  framed = false,
  title,
}: {
  readonly detail?: string;
  /** Standing on its own, as a card, rather than as a row of one. */
  readonly framed?: boolean;
  readonly title: string;
}) {
  // Settings edits a grant inside the app's router; the consent page (app.tsx) stands before it,
  // with no router, where a router Link cannot render: there it is a link to the page.
  const inApp = useInRouterContext();
  return (
    <div className={`card__row agent-grant__empty${framed ? " card" : ""}`}>
      <span className="card__row-body">
        <span className="card__row-detail">{title}</span>
        {detail ? <span className="card__row-detail">{detail}</span> : null}
      </span>
      {inApp ? (
        <Link className="btn btn--small" to={devicesPath}>
          {agentWords("consent.edge.openDevices")}
        </Link>
      ) : (
        <a className="btn btn--small" href={devicesPath}>
          {agentWords("consent.edge.openDevices")}
        </a>
      )}
    </div>
  );
}

/** A list still being read, or one that could not be: said in its place, with Try again. */
function ReadState({
  children,
  read,
}: {
  readonly children: () => ReactNode;
  readonly read: AgentOptionsRead<unknown>;
}) {
  if (read.status === "ready") return <>{children()}</>;
  if (read.status === "failed")
    return (
      <div className="card__row agent-grant__empty" role="alert">
        <span className="card__row-body">
          <span className="card__row-detail">{read.error}</span>
        </span>
        <button className="btn btn--small" onClick={read.retry} type="button">
          {agentWords("common.tryAgain")}
        </button>
      </div>
    );
  return (
    <p className="card__row agent-grant__quiet" role="status">
      {agentWords("common.loading")}
    </p>
  );
}
