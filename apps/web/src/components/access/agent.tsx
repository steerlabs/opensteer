import { Fragment, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  accessCopy as words,
  agentAccessView,
  agentAccessOptions,
  type AgentGrantDraft,
} from "@opensteer/client/access";
import {
  agentWords,
  type AccessModeOption,
  type HostClient,
  type HostSnapshot,
  type BrowserOptions,
} from "@opensteer/client/host";
import { useHostSelector } from "@opensteer/client/react";
import type { ChatGrantShape, ThreadAccessMode } from "@opensteer/core";
import { HostPluginIcon } from "../integration-icon.js";
import { LoadingRows } from "../loading-rows.js";
import { restoreFocus } from "../restore-focus.js";
import { SegmentedControl } from "../segmented-control.js";
import { SettingsSelect, SettingsSwitchRow, SettingsUnreadable } from "../settings/primitives.js";
import { Choices, RuleLink, RuleRow, ToolPicker, useAccessRead } from "./editor.js";

const selectProfiles = (snapshot: HostSnapshot) => snapshot.browserProfiles;
const selectProfileHomes = (snapshot: HostSnapshot) => snapshot.browserProfileHomes;
const selectMachines = (snapshot: HostSnapshot) => snapshot.machines;

type Page = ReturnType<typeof agentAccessView>;
type Toggle = Page["devices"][number]["rows"][number];
export function AgentRules({
  client,
  draft,
  browser,
  disabled,
  mode,
  onChange,
  onMode,
  onReady,
  chat,
  madeFor,
}: {
  client: HostClient;
  draft: AgentGrantDraft;
  browser: BrowserOptions;
  /** Nothing acts for now, as while a change is saving. */
  disabled: boolean;
  mode: ThreadAccessMode;
  onChange: (draft: AgentGrantDraft) => void;
  onMode: (mode: ThreadAccessMode) => void;
  onReady?: (ready: boolean) => void;
  /** The name of an agent already connected: a profile made for it is shown, not made again. */
  madeFor?: string;
  /** A chat holds only what its Home says it may, and has its own modes and words for them. */
  chat?: {
    readonly shape: ChatGrantShape;
    readonly modes: readonly AccessModeOption[];
    readonly modeNote: ReactNode;
  };
}) {
  const access = useAccessRead(client);
  const browserProfiles = useHostSelector(client, selectProfiles);
  const browserProfileHomes = useHostSelector(client, selectProfileHomes);
  const machines = useHostSelector(client, selectMachines);
  const options = useMemo(
    () => agentAccessOptions({ browserProfiles, browserProfileHomes, machines }, madeFor),
    [browserProfiles, browserProfileHomes, machines, madeFor],
  );
  const [open, setOpen] = useState<string | null>(null);
  /** The computer a new profile would be kept on, once the person picks another. */
  const [place, setPlace] = useState<string | null>(null);
  const toggle = (key: string) => setOpen(open === key ? null : key);
  const page = access.data && agentAccessView(access.data, draft, mode, options, chat?.shape);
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
  const ready = !!page?.valid && !access.issue;
  useLayoutEffect(() => {
    onReady?.(ready);
  }, [ready, onReady]);
  // Null where the Home places a new profile itself.
  const homes = browser.homes ?? [];
  const canCreate = !!page?.newProfile && (browser.homes === null || homes.length > 0);
  const homeRunnerId = draft.newProfile?.homeRunnerId ?? place ?? browser.defaultHome;
  const home = homes.find(({ runnerId }) => runnerId === homeRunnerId);
  const own = page?.ownProfile ?? null;
  // Made, a new profile's row takes the place of the switch that asked for it, and its keyboard.
  const ownRow = useRef<HTMLDivElement>(null);
  const asked = useRef(false);
  const given = own?.on === true;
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
          {page.choices.length > 1 ? (
            <Choices
              title={words.scopeHeading}
              choices={page.choices}
              value={page.scope}
              busy={disabled}
              onPick={(c) => onChange(c.draft)}
            />
          ) : null}
          {page.warning ? <p className="settings-footnote">{page.warning}</p> : null}
          {selected ? (
            <>
              {page.devices.length ? (
                <section className="settings-group">
                  <h2 className="settings-group__title">{words.devices}</h2>
                  <div className="card">
                    {page.devices.map((d) => (
                      <div className="rule-fold" key={d.deviceId}>
                        <RuleRow
                          title={d.title}
                          summary={d.summary}
                          open={open === d.deviceId}
                          onClick={() => toggle(d.deviceId)}
                        />
                        {open === d.deviceId ? (
                          <div className="rule-fold-body">
                            {d.note ? (
                              <p className="settings-footnote">
                                {d.note}{" "}
                                {d.link ? (
                                  <RuleLink to={d.link.destination}>{d.link.label}</RuleLink>
                                ) : null}
                              </p>
                            ) : null}
                            {d.rows.filter(({ key }) => key !== own?.key).map(control)}
                          </div>
                        ) : null}
                      </div>
                    ))}
                  </div>
                </section>
              ) : null}
              {page.plugins.length ? (
                <section className="settings-group">
                  <h2 className="settings-group__title">{words.plugins}</h2>
                  <div className="card">
                    {page.plugins.map((p) => (
                      <div className="rule-fold" key={p.pluginId}>
                        <RuleRow
                          title={p.title}
                          summary={p.summary}
                          // Open, its accounts or computers say which.
                          detail={open === p.pluginId ? null : p.detail}
                          mark={
                            <HostPluginIcon
                              client={client}
                              iconRef={p.iconRef}
                              id={p.mark}
                              name={p.title}
                            />
                          }
                          open={open === p.pluginId}
                          onClick={() => toggle(p.pluginId)}
                        />
                        {open === p.pluginId ? (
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
                                <div aria-label={p.choose} className="rule-stack" role="group">
                                  {p.sources.map((s) => (
                                    <Fragment key={JSON.stringify(s.source)}>
                                      <label className="rule-check">
                                        <input
                                          type="checkbox"
                                          checked={s.on}
                                          aria-disabled={disabled}
                                          onChange={(e) => {
                                            if (!disabled) onChange(s.set(e.currentTarget.checked));
                                          }}
                                        />
                                        <span>{s.title}</span>
                                        <small>{s.summary}</small>
                                      </label>
                                      {s.link && !p.note ? (
                                        <RuleLink to={s.link.destination}>{s.link.label}</RuleLink>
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
                    ))}
                  </div>
                </section>
              ) : null}
              {page.profiles.length || own || canCreate ? (
                <section className="settings-group">
                  <h2 className="settings-group__title">{words.profiles}</h2>
                  <div className="card">
                    {own ? <div ref={ownRow}>{control(own)}</div> : null}
                    {page.profiles.filter(({ key }) => key !== own?.key).map(control)}
                    {canCreate ? (
                      <SettingsSwitchRow
                        label={agentWords("consent.browser.newProfile")}
                        detail={
                          home && !home.online
                            ? words.offlineAt(home.name)
                            : agentWords("consent.browser.newProfile.detail")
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
                                  onChange({ ...draft, newProfile: { homeRunnerId: runnerId } });
                              }}
                            />
                          ) : null
                        }
                        onChange={(on) => {
                          if (on) asked.current = true;
                          onChange({ ...draft, newProfile: on ? { homeRunnerId } : null });
                        }}
                      />
                    ) : null}
                  </div>
                </section>
              ) : null}
              {page.tasks ? (
                <div className="card">
                  <SettingsSwitchRow
                    label={page.tasks.title}
                    detail={page.tasks.detail}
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
            <p className="settings-footnote">{chat?.modeNote ?? page.mode.note}</p>
          </section>
        </fieldset>
      )}
    </>
  );
}
