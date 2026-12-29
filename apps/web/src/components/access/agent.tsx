import { DeviceList, alsoUses } from "./device-list.js";
import { SentenceText } from "../../ui/address-text.js";
import { Fragment, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  accessCopy as words,
  availableBrowsers,
  agentUseWords,
  agentConsentFacts,
  canFoldAgentConsent,
  filesTitle,
  grantFromDraft,
  agentSignInWarning,
  agentAccessView,
  agentAccessGroups,
  agentAccessOptions,
  type AgentGrantDraft,
  type AgentAccessExpansion,
} from "@opensteer/client/access";
import {
  draftChoosesSomething,
  hostedPlaces,
  machineSelfRunnerId,
  agentWords,
  agentSentence,
  type AccessModeOption,
  type HostClient,
  type SentencePart,
  type HostSnapshot,
  type BrowserOptions,
  type BrowserRefusal,
} from "@opensteer/client/host";
import { useConnectedAgentRoster, useHostSelector } from "@opensteer/client/react";
import type { ChatGrantShape, ThreadAccessMode } from "@opensteer/core";
import { HostPluginIcon } from "../integration-icon.js";
import { LoadingRows } from "../loading-rows.js";
import { restoreFocus } from "../restore-focus.js";
import { SegmentedControl } from "../segmented-control.js";
import { SettingsSelect, SettingsSwitchRow, SettingsUnreadable } from "../settings/primitives.js";
import { Choices, RuleLink, RuleRow, ToolPicker, useAccessRead } from "./editor.js";

const selectProfiles = (snapshot: HostSnapshot) => snapshot.browserProfiles;
const selectProfileHomes = (snapshot: HostSnapshot) => snapshot.browserProfileHomes;
const selectPlaces = (snapshot: HostSnapshot) => snapshot.browserPlacements;
const selectMachines = (snapshot: HostSnapshot) => snapshot.machines;
const selectIdentity = (snapshot: HostSnapshot) => snapshot.identityConfig;

type Page = ReturnType<typeof agentAccessView>;
type Toggle = Page["devices"][number]["rows"][number];
export function AgentRules({
  client,
  draft,
  browser,
  browserRefusal,
  disabled,
  mode,
  onChange,
  onMode,
  onReady,
  onReview,
  chat,
  madeFor,
  connectionId,
  connectingName,
  appearance,
  activity,
}: {
  client: HostClient;
  draft: AgentGrantDraft;
  browser: BrowserOptions;
  browserRefusal?: BrowserRefusal | null;
  /** Nothing acts for now, as while a change is saving. */
  disabled: boolean;
  mode: ThreadAccessMode;
  onChange: (draft: AgentGrantDraft) => void;
  onMode: (mode: ThreadAccessMode) => void;
  onReady?: (ready: boolean) => void;
  onReview?: (identity: string) => void;
  /** The name of an agent already connected: a profile made for it is shown, not made again. */
  madeFor?: { id: string; name: string };
  connectionId?: string;
  connectingName?: SentencePart | undefined;
  appearance?: "consent" | "connected";
  activity?: ReactNode;
  /** A chat holds only what its Home says it may, and has its own modes and words for them. */
  chat?: {
    readonly shape: ChatGrantShape;
    readonly modes: readonly AccessModeOption[];
    readonly modeNote: ReactNode;
  };
}) {
  const access = useAccessRead(client);
  const simple = !!appearance && !chat;
  const browserProfiles = useHostSelector(client, selectProfiles);
  const browserProfileHomes = useHostSelector(client, selectProfileHomes);
  const machines = useHostSelector(client, selectMachines);
  const placements = useHostSelector(client, selectPlaces);
  const cloudProfiles = useMemo(
    () => new Set(hostedPlaces(placements).map((place) => place.profileId)),
    [placements],
  );
  const identityConfig = useHostSelector(client, selectIdentity);
  const options = useMemo(
    () =>
      agentAccessOptions(
        { browserProfiles, browserProfileHomes, machines, identityConfig },
        madeFor,
      ),
    [browserProfiles, browserProfileHomes, machines, identityConfig, madeFor],
  );
  const roster = useConnectedAgentRoster(client, { observeOnly: !simple });
  const agents = access.status === "ready" && !access.stale && !access.issue ? roster : null;
  function newBrowserSharing(runner: string | null) {
    if (!runner || !access.data || !page?.localBrowser(runner)) return null;
    const machine = machines.find((m) => machineSelfRunnerId(m) === runner);
    return alsoUses(access.data, agents, connectionId, { deviceId: machine?.id ?? null });
  }
  const [unfolded, unfold] = useState<AgentAccessExpansion>({});
  const [open, setOpen] = useState<string | null>(null);
  /** The computer a new profile would be kept on, once the person picks another. */
  const [place, setPlace] = useState<string | null>(null);
  const toggle = (key: string) => setOpen(open === key ? null : key);
  const page =
    access.data &&
    agentAccessView(access.data, draft, mode, { ...options, showsTaskFiles: simple }, chat?.shape);
  const facts =
    page && appearance === "consent" && access.data
      ? agentConsentFacts({ page, draft, browser, view: access.data, machines, roster: agents })
      : null;
  const signInWarning =
    chat || appearance === "connected"
      ? null
      : facts
        ? facts.signInWarning
        : agentSignInWarning(grantFromDraft(draft), "connection.token.create", machines);
  const canFold = facts && canFoldAgentConsent(facts);
  const groups = page && !chat ? agentAccessGroups(page, unfolded, open) : null;
  function disclosure(key: "devices" | "plugins") {
    const group = groups?.[key];
    return group ? (
      <RuleRow
        key="more"
        title={group.label}
        summary={group.expanded ? null : words.preset.none}
        open={group.expanded}
        onClick={() => {
          const pressed = document.activeElement;
          const card = pressed?.closest(".card");
          if (group.closeEditor) setOpen(null);
          unfold(group.next);
          if (group.expanded)
            restoreFocus(pressed, () =>
              card?.querySelector<HTMLElement>(".rule-fold:last-child > button"),
            );
        }}
      />
    ) : null;
  }
  const control = (r: Toggle) => (
    <div key={r.key}>
      <SettingsSwitchRow
        label={r.title}
        detail={r.detail}
        checked={r.on}
        busy={disabled}
        disabled={r.disabled}
        onChange={(on) => onChange(r.set(on))}
      />
      {r.link ? <RuleLink to={r.link.destination}>{r.link.label}</RuleLink> : null}
      {r.picker && r.setTools ? (
        <ToolPicker
          picker={r.picker}
          busy={disabled}
          onChange={(tools) => onChange(r.setTools!(tools))}
        />
      ) : null}
    </div>
  );
  const selected = draft.scope === "selected";
  const agentName = connectingName ?? (madeFor ? { name: madeFor.name } : null);
  const ready = !!page?.valid && access.status === "ready" && !access.issue && !access.stale;
  const review = JSON.stringify(facts);
  useLayoutEffect(() => {
    onReady?.(ready);
    onReview?.(review);
  }, [ready, onReady, onReview, review]);
  // Null where the Home places a new profile itself.
  const homes = browser.homes ?? [];
  const canCreate = !!page?.newProfile && (browser.homes === null || homes.length > 0);
  const homeRunnerId = draft.newProfile?.homeRunnerId ?? place ?? browser.defaultHome;
  const home = homes.find(({ runnerId }) => runnerId === homeRunnerId);
  const consent = page?.browserConsent(homeRunnerId);
  const own = page?.ownProfile ?? null;
  // Made, a new profile's row takes the place of the switch that asked for it, and its keyboard.
  const ownRow = useRef<HTMLDivElement>(null);
  const asked = useRef(false);
  const given = own?.on === true;
  // With everything on, this is the only way to narrow access. Keep it beside the warning.
  const wholeConnection = simple && appearance === "connected" && !selected;
  const scope = page && page.choices.length > 1 && (
    <Choices
      title={words.scopeHeading}
      choices={page.choices}
      value={page.scope}
      busy={disabled}
      onPick={(c) => onChange(c.draft)}
    />
  );
  const reviewControl = page && (
    <section className="rule-stack">
      <h2 className="settings-group__title">{words.beforeChanges}</h2>
      <SegmentedControl<ThreadAccessMode>
        ariaLabel={words.beforeChanges}
        value={mode}
        options={
          chat
            ? chat.modes.map(({ mode: value, label }) => ({ value, label }))
            : mode === "auto" || mode === "auto-accept-edits"
              ? [...page.mode.choices, { value: mode, label: page.mode.label }]
              : page.mode.choices
        }
        onChange={onMode}
        disabled={disabled}
      />
      {(!simple || draftChoosesSomething(draft)) && (
        <p className="settings-footnote">{chat?.modeNote ?? page.mode.note}</p>
      )}
    </section>
  );
  useLayoutEffect(() => {
    if (!asked.current || !given) return;
    asked.current = false;
    restoreFocus(null, () => ownRow.current?.querySelector<HTMLElement>("input"));
  }, [given]);
  return (
    <>
      {access.issue ? (
        <SettingsUnreadable label={words.read} held={!!access.data} onRetry={access.refresh} />
      ) : null}
      {!page && activity}
      {!page ? (
        access.issue ? null : (
          <LoadingRows rows={3} label="Loading access settings" />
        )
      ) : (
        // Saving never disables what was just pressed: that would take the keyboard's place away.
        <fieldset
          aria-busy={disabled}
          className="rule-stack agent-grant__part"
          disabled={!!access.issue}
        >
          {simple && appearance === "consent" && (
            <h2 className="settings-group__title">It may use</h2>
          )}
          {simple && selected && access.data ? (
            <DeviceList
              client={client}
              browser={
                appearance === "consent"
                  ? browser
                  : availableBrowsers(
                      {
                        browserProfiles,
                        browserProfileHomes,
                        browserPlacements: placements,
                        machines,
                      },
                      access.data,
                      browserRefusal,
                    )
              }
              machines={machines}
              cloud={!!options.cloudHome}
              editor={{
                view: access.data,
                connectionId,
                cloudProfiles,
                agents,
                newBrowserSharing,
                page,
                draft,
                busy: disabled,
                connected: appearance === "connected",
                appearance: appearance!,
                onChange,
              }}
            />
          ) : null}
          {page.warning &&
            (facts ||
              !simple ||
              !selected ||
              draft.resources.some((r) => r.kind === "device-thing")) && (
              <p className="settings-footnote">{page.warning}</p>
            )}
          {!selected && !facts && (appearance === "connected" || page.tasks) && (
            <p className="settings-footnote">
              {appearance === "connected" && (
                <>
                  {agentUseWords.everyBrowser}{" "}
                  {mode === "full-access" ? agentUseWords.settings + " " : null}
                </>
              )}
              {page.tasks?.detail}
            </p>
          )}
          {simple && (
            <>
              {appearance === "connected" && !draftChoosesSomething(draft) && (
                <p className="settings-footnote">{agentUseWords.emptyConnected}</p>
              )}
              {selected && page.tasks?.on && !page.devices.some((d) => d.main) && (
                <p className="settings-footnote">{agentUseWords.tasksWithBrowsers}</p>
              )}
              {selected &&
                !facts &&
                draft.resources.some((r) => r.kind === "plugin") &&
                page.plugins.some((p) => p.on) && (
                  <p className="settings-footnote">
                    {page.plugins
                      .filter((p) => p.on)
                      .map((p) => p.title)
                      .join(", ")}
                  </p>
                )}
              {facts?.rows.map(({ kind, title, detail }, index) =>
                (
                  selected
                    ? kind === "device-thing" || kind === "guest-browser" || kind === "plugin"
                    : kind === "tasks" || kind === "files"
                ) ? (
                  <p className="settings-footnote" key={index}>
                    <SentenceText
                      parts={detail.length ? [...title, ". ", ...detail] : title}
                      quoteNames={false}
                    />
                  </p>
                ) : null,
              )}
              {wholeConnection && scope}
              {reviewControl}
              {activity}
            </>
          )}
          {!wholeConnection && (
            <Options fold={simple && (appearance === "connected" || (selected && !!canFold))}>
              {scope}

              {selected ? (
                <>
                  {!simple && (page.profiles.length || own || canCreate) ? (
                    <section className="settings-group">
                      <h2 className="settings-group__title">{words.profiles}</h2>
                      <div className="card">
                        {own ? <div ref={ownRow}>{control(own)}</div> : null}
                        {canCreate ? (
                          <SettingsSwitchRow
                            label={
                              // The picker names the computer where there are several.
                              homes.length === 1 && homes[0]!.name
                                ? `${agentWords("consent.browser.newProfile")} · ${homes[0]!.name}`
                                : agentWords("consent.browser.newProfile")
                            }
                            detail={
                              <>
                                {agentName && consent ? (
                                  <SentenceText
                                    parts={agentSentence(consent, { agent: agentName })}
                                  />
                                ) : (
                                  agentWords("consent.browser.newProfile.detail")
                                )}
                                {home && !home.online ? " " + words.offlineAt(home.name) : null}
                              </>
                            }
                            checked={!!draft.newProfile}
                            busy={disabled}
                            menu={
                              homes.length > 1 ? (
                                <SettingsSelect
                                  label={words.keepProfileOn}
                                  options={homes.map((h) => ({ value: h.runnerId, label: h.name }))}
                                  value={homeRunnerId ?? ""}
                                  busy={disabled}
                                  onChange={(runnerId) => {
                                    setPlace(runnerId);
                                    if (draft.newProfile)
                                      onChange({
                                        ...draft,
                                        newProfile: page.newBrowser(runnerId),
                                      });
                                  }}
                                />
                              ) : null
                            }
                            onChange={(on) => {
                              if (on) asked.current = true;
                              onChange({
                                ...draft,
                                newProfile: on ? page.newBrowser(homeRunnerId) : null,
                              });
                            }}
                          />
                        ) : null}
                        {page.profiles.filter(({ key }) => key !== own?.key).map(control)}
                      </div>
                    </section>
                  ) : null}
                  {page.devices.length ? (
                    <section className="settings-group">
                      <h2 className="settings-group__title">{words.devices}</h2>
                      <div className="card">
                        {(groups?.devices.items ?? page.devices).map((d) =>
                          d ? (
                            <div className="rule-fold" key={`device:${d.deviceId}`}>
                              <RuleRow
                                title={d.title}
                                summary={
                                  simple && d.summary === words.preset.none ? null : d.summary
                                }
                                open={open === `device:${d.deviceId}`}
                                onClick={() => toggle(`device:${d.deviceId}`)}
                              />
                              {open === `device:${d.deviceId}` ? (
                                <div className="rule-fold-body">
                                  {d.note ? (
                                    <p className="settings-footnote">
                                      {d.note}{" "}
                                      {d.link ? (
                                        <RuleLink to={d.link.destination}>{d.link.label}</RuleLink>
                                      ) : null}
                                    </p>
                                  ) : null}
                                  {simple &&
                                    !d.access.features.length &&
                                    control({
                                      ...d.whole,
                                      title: "Whole computer, including future additions",
                                      detail: `Includes apps, plugins and ${d.wholeBrowsers}. It can use their sign-ins. ${d.main ? "Files and commands come with Tasks." : "Includes files and commands where allowed."}`,
                                    })}
                                  {d.rows
                                    .filter(
                                      (r) =>
                                        !simple ||
                                        (r.key !== d.whole.key &&
                                          r.key !== d.computerUse?.key &&
                                          !(d.main && r.key === "files")),
                                    )
                                    .map((r) =>
                                      control(
                                        simple && r.key === "files"
                                          ? { ...r, title: filesTitle(d.access) }
                                          : r,
                                      ),
                                    )}
                                </div>
                              ) : null}
                            </div>
                          ) : (
                            disclosure("devices")
                          ),
                        )}
                      </div>
                    </section>
                  ) : null}
                  {page.plugins.length ? (
                    <section className="settings-group">
                      <h2 className="settings-group__title">{words.plugins}</h2>
                      <div className="card">
                        {(groups?.plugins.items ?? page.plugins).map((p) =>
                          p ? (
                            <div className="rule-fold" key={`plugin:${p.pluginId}`}>
                              <RuleRow
                                title={p.title}
                                summary={p.summary}
                                // Open, its accounts or computers say which.
                                detail={open === `plugin:${p.pluginId}` ? null : p.detail}
                                mark={
                                  <HostPluginIcon
                                    client={client}
                                    iconRef={p.iconRef}
                                    id={p.mark}
                                    name={p.title}
                                  />
                                }
                                open={open === `plugin:${p.pluginId}`}
                                onClick={() => toggle(`plugin:${p.pluginId}`)}
                              />
                              {open === `plugin:${p.pluginId}` ? (
                                <div className="rule-fold-body">
                                  {p.note ? (
                                    <p className="settings-footnote">
                                      {p.note}{" "}
                                      {p.link ? (
                                        <RuleLink to={p.link.destination}>{p.link.label}</RuleLink>
                                      ) : null}
                                    </p>
                                  ) : null}
                                  {p.choose ? (
                                    <>
                                      <div className="rule-heading">
                                        <p className="settings-footnote">{p.choose}</p>
                                        {p.all ? (
                                          <button
                                            aria-disabled={disabled}
                                            aria-label={p.all.spoken}
                                            className="settings-link"
                                            onClick={() => {
                                              if (!disabled) onChange(p.all!.set());
                                            }}
                                            type="button"
                                          >
                                            {p.all.label}
                                          </button>
                                        ) : null}
                                      </div>
                                      <div
                                        aria-label={p.choose}
                                        className="rule-stack"
                                        role="group"
                                      >
                                        {p.sources.map((s) => (
                                          <Fragment key={JSON.stringify(s.source)}>
                                            <label className="rule-check">
                                              <input
                                                type="checkbox"
                                                checked={s.on}
                                                aria-disabled={disabled}
                                                onChange={(e) => {
                                                  if (!disabled)
                                                    onChange(s.set(e.currentTarget.checked));
                                                }}
                                              />
                                              <span>{s.title}</span>
                                              <small>{s.summary}</small>
                                            </label>
                                            {s.link && !p.note ? (
                                              <RuleLink to={s.link.destination}>
                                                {s.link.label}
                                              </RuleLink>
                                            ) : null}
                                          </Fragment>
                                        ))}
                                      </div>
                                    </>
                                  ) : (
                                    <SettingsSwitchRow
                                      label={p.label}
                                      checked={p.on}
                                      busy={disabled}
                                      onChange={(on) => onChange(p.set(on))}
                                    />
                                  )}
                                  {/* Under all of them, so nothing moves when one is ticked. */}
                                  {p.picker
                                    ? null
                                    : p.sources.map((s) =>
                                        s.picker ? (
                                          <ToolPicker
                                            key={JSON.stringify(s.source)}
                                            picker={s.picker}
                                            busy={disabled}
                                            onChange={(tools) => onChange(s.setTools(tools))}
                                          />
                                        ) : null,
                                      )}
                                  {p.picker ? (
                                    <ToolPicker
                                      picker={p.picker}
                                      busy={disabled}
                                      onChange={(tools) => onChange(p.setTools(tools))}
                                    />
                                  ) : null}
                                </div>
                              ) : null}
                            </div>
                          ) : (
                            disclosure("plugins")
                          ),
                        )}
                      </div>
                    </section>
                  ) : null}
                  {page.tasks ? (
                    <div className="card">
                      <SettingsSwitchRow
                        label={page.tasks.title}
                        detail={
                          simple && page.tasks.on
                            ? "Files and commands on the entire main computer. " + page.tasks.detail
                            : page.tasks.detail
                        }
                        checked={page.tasks.on}
                        busy={disabled}
                        onChange={(on) => onChange(page.tasks!.set(on))}
                      />
                    </div>
                  ) : null}
                  {page.other.length ? (
                    <section className="settings-group">
                      <h2 className="settings-group__title">{words.savedChoices}</h2>
                      <div className="card">{page.other.map(control)}</div>
                    </section>
                  ) : null}
                </>
              ) : null}
              {!simple && reviewControl}
            </Options>
          )}
          {signInWarning && (
            <p className="settings-footnote" data-sign-in-warning="">
              {signInWarning}
            </p>
          )}
        </fieldset>
      )}
    </>
  );
}

function Options({ fold, children }: { fold: boolean; children: ReactNode }) {
  if (!fold) return <>{children}</>;
  return (
    <details className="agent-options">
      <summary>{agentUseWords.moreAccess}</summary>
      <div className="rule-stack">{children}</div>
    </details>
  );
}
