import { useLayoutEffect, useMemo, useState } from "react";
import {
  accessCopy as words,
  agentAccessView,
  readAgentAccessOptions,
  type AgentGrantDraft,
} from "@opensteer/client/access";
import {
  agentWords,
  draftNewProfileHome,
  type HostClient,
  type BrowserOptions,
} from "@opensteer/client/host";
import { useClientRead } from "@opensteer/client/react";
import { createClientRead } from "@opensteer/client/reads";
import type { ThreadAccessMode } from "@opensteer/core";
import { IntegrationIcon } from "../integration-icon.js";
import { LoadingRows } from "../loading-rows.js";
import { SegmentedControl } from "../segmented-control.js";
import {
  SettingsSelect,
  SettingsRow,
  SettingsSwitch,
  SettingsUnreadable,
} from "../settings/primitives.js";
import { useDisposedWithView } from "../use-action.js";
import { Choices, RuleLink, RuleRow, ToolPicker, useAccessRead } from "./editor.js";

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
  initialPlugin,
  onReady,
}: {
  client: HostClient;
  draft: AgentGrantDraft;
  browser: BrowserOptions;
  disabled: boolean;
  mode: ThreadAccessMode;
  onChange: (draft: AgentGrantDraft) => void;
  onMode: (mode: ThreadAccessMode) => void;
  initialPlugin?: string | null;
  onReady?: (ready: boolean) => void;
}) {
  const access = useAccessRead(client);
  const resource = useMemo(
    () =>
      createClientRead(client, {
        key: "agent-access-options",
        label: "profiles and apps",
        read: (signal) => readAgentAccessOptions(client, signal),
        subscribeInvalidation: (invalidate) => {
          const release = client.watchPersonalResource("machine", invalidate);
          const connections = client.subscribeConnectionsChanged(invalidate);
          return () => {
            release();
            connections();
          };
        },
      }),
    [client],
  );
  useDisposedWithView(resource);
  const options = useClientRead(resource, { enabled: draft.scope === "selected" });
  const [open, setOpen] = useState<string | null>(initialPlugin ?? null);
  const toggle = (key: string) => setOpen(open === key ? null : key);
  const page =
    access.data &&
    agentAccessView(access.data, draft, mode, options.data ?? { apps: [], profiles: [] });
  const home = draftNewProfileHome(draft, browser);
  const control = (r: Toggle) => (
    <div key={r.key}>
      <SettingsRow
        title={r.title}
        detail={r.detail}
        action={
          <SettingsSwitch
            label={r.title}
            checked={r.on}
            disabled={disabled || r.disabled}
            onChange={(on) => onChange(r.set(on))}
          />
        }
      />
      {r.link ? <RuleLink to={r.link.destination}>{r.link.label}</RuleLink> : null}
    </div>
  );
  const selected = draft.scope === "selected";
  const ready = !!page?.valid && !access.issue && (!selected || (!!options.data && !options.issue));
  useLayoutEffect(() => {
    onReady?.(ready);
  }, [ready, onReady]);
  const canCreate = browser.homes === null || browser.homes.length > 0 || !!draft.newProfile;
  return (
    <>
      {access.issue ? (
        <SettingsUnreadable label={words.read} held={!!access.data} onRetry={access.refresh} />
      ) : null}
      {selected && options.issue ? (
        <SettingsUnreadable label="profiles and apps" onRetry={options.refresh} />
      ) : null}
      {!page ? (
        access.issue ? null : (
          <LoadingRows rows={3} label="Loading access settings" />
        )
      ) : (
        <fieldset className="rule-stack agent-grant__part" disabled={disabled || !!access.issue}>
          <Choices
            title={words.scopeHeading}
            choices={page.choices}
            value={page.scope}
            onPick={(c) => onChange(c.draft)}
          />
          {selected ? (
            <>
              {!options.data ? (
                options.issue ? null : (
                  <LoadingRows rows={3} label="Loading choices" />
                )
              ) : (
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
                                {d.rows.map(control)}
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
                              detail={p.detail}
                              mark={
                                <IntegrationIcon
                                  id={p.pluginId}
                                  icon={p.icon ?? undefined}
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
                                <SettingsRow
                                  title={p.label}
                                  action={
                                    <SettingsSwitch
                                      label={p.label}
                                      checked={p.on}
                                      disabled={disabled || p.disabled}
                                      onChange={(on) => onChange(p.set(on))}
                                    />
                                  }
                                />
                                {p.on
                                  ? p.sources.map((s) => (
                                      <div className="rule-stack" key={JSON.stringify(s.source)}>
                                        {p.sources.length > 1 || s.disabled ? (
                                          <label className="rule-check">
                                            <input
                                              type="checkbox"
                                              checked={s.on}
                                              disabled={disabled || s.disabled}
                                              onChange={(e) =>
                                                onChange(s.set(e.currentTarget.checked))
                                              }
                                            />
                                            <span>{s.title}</span>
                                            <small>{s.summary}</small>
                                          </label>
                                        ) : null}
                                        {s.link && !p.note ? (
                                          <RuleLink to={s.link.destination}>
                                            {s.link.label}
                                          </RuleLink>
                                        ) : null}
                                        {!p.picker && s.picker ? (
                                          <ToolPicker
                                            picker={s.picker}
                                            busy={disabled}
                                            onChange={(tools) => onChange(s.setTools(tools))}
                                          />
                                        ) : null}
                                      </div>
                                    ))
                                  : null}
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
                  {page.profiles.length || canCreate ? (
                    <section className="settings-group">
                      <h2 className="settings-group__title">{words.profiles}</h2>
                      <div className="card">
                        {page.profiles.map(control)}
                        {canCreate ? (
                          <SettingsRow
                            title={agentWords("consent.browser.newProfile")}
                            detail={agentWords("consent.browser.newProfile.detail")}
                            action={
                              <SettingsSwitch
                                label={agentWords("consent.browser.newProfile")}
                                checked={!!draft.newProfile}
                                disabled={disabled}
                                onChange={(on) =>
                                  onChange({
                                    ...draft,
                                    newProfile: on ? { homeRunnerId: browser.defaultHome } : null,
                                  })
                                }
                              />
                            }
                          />
                        ) : null}
                        {draft.newProfile && browser.homes?.length ? (
                          <SettingsRow
                            title="Keep profile on"
                            detail={home && !home.online ? "Offline" : null}
                            action={
                              <SettingsSelect
                                label="Keep profile on"
                                options={browser.homes.map((h) => ({
                                  value: h.runnerId,
                                  label: h.name,
                                }))}
                                value={draft.newProfile.homeRunnerId ?? ""}
                                onChange={(homeRunnerId) =>
                                  onChange({ ...draft, newProfile: { homeRunnerId } })
                                }
                              />
                            }
                          />
                        ) : null}
                      </div>
                    </section>
                  ) : null}
                  <div className="card">
                    <SettingsRow
                      title="Tasks"
                      action={
                        <SettingsSwitch
                          label="Tasks"
                          checked={page.tasks.on}
                          disabled={disabled}
                          onChange={(on) => onChange(page.tasks.set(on))}
                        />
                      }
                    />
                  </div>
                  {page.other.length ? (
                    <section className="settings-group">
                      <h2 className="settings-group__title">{words.savedChoices}</h2>
                      <div className="card">{page.other.map(control)}</div>
                    </section>
                  ) : null}
                </>
              )}
            </>
          ) : null}
          <section className="rule-stack">
            <h2 className="settings-group__title">{words.beforeChanges}</h2>
            <SegmentedControl<ThreadAccessMode>
              ariaLabel={words.beforeChanges}
              value={mode}
              options={
                mode === "auto" || mode === "auto-accept-edits"
                  ? [...page.mode.choices, { value: mode, label: page.mode.label }]
                  : page.mode.choices
              }
              onChange={onMode}
              disabled={disabled}
            />
            <p className="settings-footnote">{page.mode.note}</p>
          </section>
        </fieldset>
      )}
    </>
  );
}
