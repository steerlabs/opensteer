import { useId, useState } from "react";
import { Link, Navigate, useParams, useSearchParams } from "react-router";
import {
  accessCopy as words,
  devicePluginsView,
  pluginAccessRows,
  pluginAccessView,
  type AccessDeviceView,
  type AccessPluginView,
  type AccessView,
} from "@opensteer/client/access";
import { useConnectedAgents } from "@opensteer/client/react";
import { ComputerUseDataAppIdSchema } from "@opensteer/protocol";
import { useShell } from "../app-shell.js";
import { useHereId } from "../computers/here.js";
import { Icon } from "../icon.js";
import { IntegrationIcon } from "../integration-icon.js";
import { pluginsPath } from "../plugins/plugin-paths.js";
import { SegmentedControl } from "../segmented-control.js";
import {
  SectionHeader,
  SettingsError,
  SettingsRow,
  SettingsSearchField,
  SettingsUnreadable,
} from "../settings/primitives.js";
import { act, failureWords } from "../use-action.js";
import {
  AccessEditor,
  accessPath,
  Decision,
  RuleLink,
  RuleRow,
  ToolPicker,
  type Editor,
} from "./editor.js";

export function PluginRulesList({ view, query = "" }: { view: AccessView; query?: string }) {
  const rows = pluginAccessRows(view, query);
  return rows.length ? (
    <div className="card">
      {rows.map((row) => (
        <RuleRow
          key={row.plugin.pluginId}
          title={row.title}
          detail={row.detail}
          summary={row.summary}
          mark={<RuleMark row={row} />}
          to={accessPath({ ...row.destination, source: { kind: "plugin" } })}
        />
      ))}
    </div>
  ) : (
    <p className="settings-footnote" role="status">
      {query ? words.noPluginMatch : words.noPlugins}
    </p>
  );
}

function RuleMark({ row }: { row: { plugin: AccessPluginView; title: string } }) {
  const { icon, pluginId } = row.plugin;
  return <IntegrationIcon id={pluginId} icon={icon ?? undefined} name={row.title} />;
}

export function DevicePluginRules({
  editor,
  device,
}: {
  editor: Editor;
  device: AccessDeviceView;
}) {
  const [query, setQuery] = useState("");
  const page = devicePluginsView(editor.view, device, query);
  const id = useId();
  return (
    <>
      <SectionHeader title={page.title} lead={page.lead} />
      {page.note ? <p className="settings-footnote">{page.note}</p> : null}
      {page.search ? (
        <SettingsSearchField label={page.search} value={query} onChange={setQuery} />
      ) : null}
      {page.groups.map((group) => (
        <section className="settings-group" key={group.key} aria-labelledby={id + group.key}>
          <h2 className="settings-group__title" id={id + group.key}>
            {group.title} <span className="rule-count">{group.rows.length}</span>
          </h2>
          <div className="card rule-list">
            {group.rows.map((row) => (
              <RuleRow
                key={row.plugin.pluginId}
                title={row.title}
                detail={row.detail}
                mark={<RuleMark row={row} />}
                to={accessPath(row.destination)}
                {...(page.note ? { summary: row.summary } : {})}
              >
                {page.note ? null : (
                  <Decision
                    title={row.title}
                    value={row.decision}
                    editor={editor}
                    change={row.change}
                  />
                )}
              </RuleRow>
            ))}
          </div>
        </section>
      ))}
      {page.empty ? (
        <p className="settings-footnote" role="status">
          {page.empty}
        </p>
      ) : null}
    </>
  );
}

export function PluginRules({
  plugin,
  editor,
  initial,
  setupDeviceId,
}: {
  plugin: AccessPluginView;
  editor: Editor;
  initial?: string | null | undefined;
  setupDeviceId?: string;
}) {
  const { hostClient } = useShell();
  const agents = useConnectedAgents(setupDeviceId ? null : hostClient);
  const page = pluginAccessView(
    editor.view,
    plugin,
    setupDeviceId ? { setupDeviceId } : { connections: agents.connections ?? [] },
  );
  const [open, setOpen] = useState<string | null>(
    () =>
      page.sources.find((s) => {
        const source = s.target.source;
        return source.kind === "device"
          ? source.deviceId === initial
          : source.kind === "account" && source.accountId === initial;
      })?.key ??
      page.sources[0]?.key ??
      null,
  );
  const { save, busy } = editor;
  return (
    <>
      <section className="settings-group">
        {page.heading ? <h2 className="settings-group__title">{page.heading}</h2> : null}
        {!page.sources.length ? (
          <p className="settings-footnote">No sources yet.</p>
        ) : (
          <div className="card">
            {page.sources.map((s) => {
              const expanded = open === s.key;
              const source = s.target.source;
              return (
                <div className="rule-fold" key={s.key}>
                  <RuleRow
                    title={s.title}
                    detail={s.detail}
                    summary={s.summary}
                    open={expanded}
                    onClick={() => setOpen(expanded ? null : s.key)}
                    mark={
                      <Icon
                        name={
                          source.kind === "device"
                            ? editor.view.devices.find((d) => d.deviceId === source.deviceId)
                                ?.screen
                              ? "phone"
                              : "laptop"
                            : "key"
                        }
                      />
                    }
                  />
                  {expanded ? (
                    <div className="rule-fold-body">
                      {s.choices.length ? (
                        <SegmentedControl
                          ariaLabel={"Access on " + s.title}
                          disabled={busy}
                          value={s.decision}
                          options={s.choices}
                          onChange={(value) => {
                            if (value !== s.decision) void save(s.change(value));
                          }}
                        />
                      ) : null}
                      {s.note ? (
                        <p className="settings-footnote">
                          {s.note}{" "}
                          {s.link ? (
                            <RuleLink to={s.link.destination}>{s.link.label}</RuleLink>
                          ) : null}
                        </p>
                      ) : null}
                      {s.needs ? (
                        <SourceNeeds
                          needs={s.needs}
                          plugin={plugin}
                          deviceId={source.kind === "device" ? source.deviceId : null}
                          canSetUp={s.needsPermission}
                          readOnly={s.picker?.scope.kind === "readOnly"}
                        />
                      ) : null}
                      {s.picker ? (
                        <ToolPicker
                          busy={busy}
                          picker={s.picker}
                          onChange={(tools) => void save(s.changeTools(tools))}
                        />
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </section>
      {page.who.length ? (
        <section className="settings-group">
          <h2 className="settings-group__title">{words.who}</h2>
          {agents.readFailed ? (
            <SettingsUnreadable label="connected agents" onRetry={() => void agents.refresh?.()} />
          ) : null}
          <div className="card">
            {page.who.map((row) => (
              <RuleRow
                key={row.destination?.connectionId ?? "tasks"}
                title={row.title}
                summary={row.summary}
                {...(row.destination ? { to: accessPath(row.destination) } : {})}
              />
            ))}
          </div>
        </section>
      ) : null}
    </>
  );
}
function SourceNeeds({
  needs,
  plugin,
  deviceId,
  canSetUp,
  readOnly,
}: {
  needs: NonNullable<AccessPluginView["sources"][number]["needs"]>;
  plugin: AccessPluginView;
  deviceId: string | null;
  canSetUp: boolean;
  readOnly: boolean;
}) {
  const { desktopBridge } = useShell();
  const here = useHereId();
  const id = ComputerUseDataAppIdSchema.safeParse(plugin.pluginId);
  const [error, setError] = useState<string | null>(null);
  return (
    <>
      <SettingsRow
        {...needs}
        action={
          canSetUp && id.success && desktopBridge && deviceId === here ? (
            <button
              type="button"
              className="btn btn--small"
              onClick={() => {
                setError(null);
                void act(null, { label: "open System Settings" }, () =>
                  desktopBridge.openComputerAppSetup({
                    definitionId: id.data,
                    access: readOnly ? "read" : "read-write",
                  }),
                ).catch((reason) => setError(failureWords(reason)));
              }}
            >
              Set up
            </button>
          ) : null
        }
      />
      <SettingsError message={error} />
    </>
  );
}

export function PluginBack() {
  const [search] = useSearchParams();
  const id = search.get("device");
  return (
    <Link
      className="plugins-back"
      to={id ? accessPath({ page: "plugins", deviceId: id }) : pluginsPath}
    >
      <Icon name="arrow-left" />
      {words.plugins}
    </Link>
  );
}
export function PluginAccessPage({ plugin, editor }: { plugin: AccessPluginView; editor: Editor }) {
  const [search] = useSearchParams();
  return (
    <div className="plugins-area plugin-page">
      <PluginBack />
      <SectionHeader title={plugin.name} lead={pluginAccessView(editor.view, plugin).detail} />
      <PluginRules
        plugin={plugin}
        editor={editor}
        initial={search.get("device") ?? search.get("account")}
      />
    </div>
  );
}
export function LegacyTool() {
  const { deviceId = "", connectionId } = useParams();
  const { hostClient } = useShell();
  return (
    <AccessEditor client={hostClient}>
      {({ view }) => {
        const p = view.plugins.find((p) =>
          p.sources.some(
            (s) =>
              s.grantTarget?.kind === "device-account" &&
              s.grantTarget.integrationConnectionId === connectionId,
          ),
        );
        return <LegacyApp deviceId={deviceId} view={view} definitionId={p?.pluginId ?? ""} />;
      }}
    </AccessEditor>
  );
}
export function LegacyApp({
  deviceId,
  view,
  definitionId,
}: {
  deviceId: string;
  view: AccessView;
  definitionId: string;
}) {
  const here = view.plugins
    .find((plugin) => plugin.pluginId === definitionId)
    ?.sources.find(({ source }) => source.kind === "device" && source.deviceId === deviceId);
  return (
    <Navigate
      replace
      to={accessPath(
        here
          ? { page: "plugin", pluginId: definitionId, source: here.source }
          : { page: "plugins", deviceId },
      )}
    />
  );
}
