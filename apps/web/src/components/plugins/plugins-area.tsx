import { companyRefuses, fromCompany } from "@opensteer/client/host";
import { accessCopy } from "@opensteer/client/access";
import { DeviceIdSchema, type DeviceId } from "@opensteer/core";
import { act, failureWords, readWords } from "../use-action.js";
import { useEffect, useId, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router";
import {
  computersOff,
  installPlugin,
  pluginCatalogListView,
  pluginCatalogReader,
  subscribePluginCatalogInvalidation,
  pluginEngineNotice,
  pluginInstallView,
  pluginView,
  type PluginCatalogEntryView,
  type PluginEngineStateView,
  type PluginSummaryView,
} from "@opensteer/client/plugins";
import {
  useDebouncedValue,
  usePagedList,
  usePluginsList,
  usePluginEngine as usePluginEngineState,
} from "@opensteer/client/react";
import { AddButton } from "../add-button.js";
import { useShell } from "../app-shell.js";
import { useHereDeviceId } from "../devices/device-permissions.js";
import { deviceRoute, devicesRoute } from "../devices/device-routes.js";
import { Dialog } from "../dialog.js";
import { Icon } from "../icon.js";
import { PluginIcon } from "../integration-icon.js";
import { LoadingRows } from "../loading-rows.js";
import { OptionRow } from "../option-row.js";
import {
  SectionHeader,
  SettingsError,
  SettingsSearchField,
  SettingsSegmented,
} from "../settings/primitives.js";
import { AgentHomeSkills } from "./agent-home-skills.js";
import { MacAppsNote } from "./mac-apps-note.js";
import { PluginAccounts } from "./plugin-accounts.js";
import { PluginPage } from "./plugin-page.js";
import { pluginAccountsPath, pluginPath, pluginsPath } from "./plugin-paths.js";
import { Notice, InlineFailure } from "../notice.js";
import { failureSentence } from "@opensteer/client/feedback";

export { pluginAccountsPath, pluginPath, pluginsPath };
const skillsPath = `${pluginsPath}/skills`;

/** The plugin engine's state for this Host. */
export function usePluginEngine(initial: PluginEngineStateView | null) {
  return usePluginEngineState(useShell().hostClient, initial);
}

/** A plugin as it is shown to the person here, or as it is on the one computer listed. */
export function usePluginView(plugin: PluginSummaryView, deviceId?: DeviceId) {
  const { machines } = useShell().snapshot;
  return pluginView(plugin, { hereId: useHereDeviceId(), off: computersOff(machines), deviceId });
}

export function EngineNotice({ engine }: { readonly engine: PluginEngineStateView | null }) {
  const notice = pluginEngineNotice(engine);
  if (!notice) return null;
  const said = failureSentence({ title: notice.text, detail: notice.detail ?? null });
  return notice.tone === "error" ? (
    <InlineFailure>{said}</InlineFailure>
  ) : (
    <Notice live>{said}</Notice>
  );
}

/**
 * Settings → Plugins. Opening it is one read of the installed list; the
 * catalog loads only when opened, and a plugin's page only when chosen.
 */
export function PluginsArea() {
  const { pathname } = useLocation();
  const suffix = pathname.slice(pluginsPath.length).split("/").filter(Boolean);
  if (suffix[0] === "catalog" || suffix[0] === "add") return <PluginCatalog />;
  if (suffix[0] === "installed" && suffix[1])
    return <PluginPage key={suffix[1]} pluginId={decodeURIComponent(suffix[1])} />;
  if (suffix[0] === "skills") return <AgentHomeSkills />;
  if (suffix[0] === "accounts") return <PluginAccounts />;
  return <InstalledPlugins />;
}

/** Every installed plugin, or with `?device=` those on one computer, as its page links to them. */
function InstalledPlugins() {
  const { hostClient, snapshot } = useShell();
  const [params] = useSearchParams();
  const deviceId = DeviceIdSchema.safeParse(params.get("device")).data;
  const device = deviceId && snapshot.machines.find(({ id }) => id === deviceId);
  const [search, setSearch] = useState("");
  const query = useDebouncedValue(search.trim());
  const { list, state: installed } = usePluginsList(hostClient, {
    ...(query ? { query } : {}),
    ...(deviceId ? { deviceId } : {}),
  });
  const engine = usePluginEngine(installed.engine);
  const { plugins } = installed;
  return (
    <div className="plugins-area">
      {device ? (
        <Link className="plugins-back" to={deviceRoute(device.id)}>
          <Icon name="arrow-left" />
          {device.name}
        </Link>
      ) : null}
      <SectionHeader
        title={device ? `Plugins on ${device.name}` : "Plugins"}
        lead={null}
        action={
          <Link className="btn btn--primary btn--small" to={`${pluginsPath}/catalog`}>
            <Icon name="plus" />
            Add
          </Link>
        }
      />
      {query || (plugins && plugins.length > 5) ? (
        <SettingsSearchField label="Search plugins" value={search} onChange={setSearch} />
      ) : null}
      {device && computersOff([device]).size ? (
        <p className="settings-footnote">
          {accessCopy.sourceOff(device.name)}{" "}
          <Link className="settings-link" to={deviceRoute(device.id)}>
            {accessCopy.open(device.name)}
          </Link>
        </p>
      ) : null}
      {query ? null : <MacAppsNote deviceId={deviceId} plugins={plugins} />}
      <EngineNotice engine={engine} />
      <SettingsError message={installed.error} />
      {installed.error && !plugins ? (
        <button className="btn plugins-retry" onClick={() => void list.reload()} type="button">
          Try again
        </button>
      ) : plugins === null ? (
        <LoadingRows label="Loading plugins" rows={3} />
      ) : plugins.length === 0 ? (
        query ? (
          <p className="settings-catalog__empty">No plugins match your search.</p>
        ) : (
          <div className="plugins-empty">
            <span aria-hidden className="plugins-empty__glyph">
              <Icon name="puzzle" />
            </span>
            <p className="plugins-empty__title">
              {device ? `No plugins on ${device.name}` : "No plugins yet"}
            </p>
            <p className="plugins-empty__detail">
              {companyRefuses(snapshot.company, "plugins")
                ? "Add one from the catalog."
                : "Add one from the catalog, or ask your agent to build one for you."}
            </p>
            <Link className="btn btn--primary" to={`${pluginsPath}/catalog`}>
              Browse the catalog
            </Link>
          </div>
        )
      ) : (
        <>
          <ul aria-label="Installed plugins" className="card plugins-installed-list" role="list">
            {plugins.map((plugin) => (
              <li key={plugin.id}>
                <InstalledRow deviceId={deviceId} plugin={plugin} />
              </li>
            ))}
          </ul>
          <SettingsError message={readWords(installed.moreError)} />
          {installed.cursor ? (
            <button
              className="btn"
              disabled={installed.loadingMore}
              onClick={() => void list.more()}
              type="button"
            >
              {installed.loadingMore ? "Loading…" : "Show more plugins"}
            </button>
          ) : null}
        </>
      )}
      {device ? null : (
        <div className="card">
          <Link className="card__row plugins-link-row" to={pluginAccountsPath}>
            <span aria-hidden className="plugins-link-row__glyph">
              <Icon name="key" />
            </span>
            <span className="card__row-body">
              <span className="card__row-title">Connected accounts</span>
              <span className="card__row-detail">The sign-ins and keys your plugins use</span>
            </span>
            <Icon name="chevron-right" />
          </Link>
          <Link className="card__row plugins-link-row" to={skillsPath}>
            <span aria-hidden className="plugins-link-row__glyph">
              <Icon name="code" />
            </span>
            <span className="card__row-body">
              <span className="card__row-title">Skills</span>
              <span className="card__row-detail">Instructions your agent keeps in its folder</span>
            </span>
            <Icon name="chevron-right" />
          </Link>
        </div>
      )}
    </div>
  );
}

/** What it is, and at the end whether it works or the first thing it needs. */
function InstalledRow({
  deviceId,
  plugin,
}: {
  readonly deviceId: DeviceId | undefined;
  readonly plugin: PluginSummaryView;
}) {
  const { title, description, facts, icon, summary } = usePluginView(plugin, deviceId);
  const given = fromCompany(useShell().snapshot.company, plugin);
  return (
    <Link
      className="card__row plugins-row"
      to={pluginPath(plugin.id) + (deviceId ? `?device=${encodeURIComponent(deviceId)}` : "")}
    >
      <PluginIcon iconRef={plugin.iconRef} id={icon} name={title} />
      <span className="card__row-body">
        <span className="card__row-title">{title}</span>
        <span className="card__row-detail plugins-row__description">
          {given ? [given, description].filter(Boolean).join(" · ") : (description ?? facts[0])}
        </span>
      </span>
      <span className={`plugins-status plugins-status--${summary.tone}`}>
        <span aria-hidden className="plugins-status__dot" />
        {summary.label}
      </span>
      <Icon name="chevron-right" />
    </Link>
  );
}

type Installed = Extract<
  Awaited<ReturnType<typeof installPlugin>>,
  { readonly status: "installed" }
>;
/** A plugin just installed opens on its page, with the account it needs asked for over it. */
function useOpenInstalled() {
  const { openPluginConnect } = useShell();
  const navigate = useNavigate();
  return ({ needs, pluginId }: Installed) => {
    if (needs) openPluginConnect({ target: needs, installed: true });
    void navigate(pluginPath(pluginId));
  };
}

function PluginCatalog() {
  const { hostClient } = useShell();
  const openInstalled = useOpenInstalled();
  const [fromAddress, setFromAddress] = useState(false);
  const [query, setQuery] = useState("");
  // Each pause in typing is one read of the Host, not each keystroke.
  const search = useDebouncedValue(query.trim());
  const list = usePagedList(
    pluginCatalogReader(hostClient, search),
    `catalog:${search}`,
    hostClient,
    subscribePluginCatalogInvalidation(hostClient),
  );
  const view = pluginCatalogListView(list, search);
  const [adding, setAdding] = useState<PluginCatalogEntryView | null>(null);
  return (
    <div className="plugins-area">
      <Link className="plugins-back" to={pluginsPath}>
        <Icon name="arrow-left" />
        Plugins
      </Link>
      <SectionHeader title="Catalog" lead={null} />
      <SettingsSearchField autoFocus label="Search the catalog" value={query} onChange={setQuery} />
      <SettingsError
        message={
          view.kind === "failed"
            ? view.text
            : view.kind === "entries"
              ? (view.issue?.text ?? null)
              : null
        }
      />
      {view.kind === "entries" && view.issue?.retry ? (
        // Entries already shown stay; a recoverable failed read can still be retried.
        <button className="btn plugins-retry" onClick={list.reload} type="button">
          Try again
        </button>
      ) : null}
      {view.kind === "loading" ? (
        <LoadingRows label="Loading the catalog" rows={4} />
      ) : view.kind === "failed" ? (
        view.retry ? (
          <button className="btn plugins-retry" onClick={list.reload} type="button">
            Try again
          </button>
        ) : null
      ) : view.kind === "empty" ? (
        <p className="settings-catalog__empty">{view.text}</p>
      ) : (
        <div className="card plugins-catalog" role="list">
          {list.items.map((entry) => (
            <div className="card__row plugins-catalog__row" key={entry.id} role="listitem">
              <PluginIcon iconRef={entry.iconRef} id={entry.id} name={entry.name} />
              <span className="card__row-body">
                <span className="card__row-title">
                  {entry.name}
                  {entry.runsOn ? (
                    <span className="chip plugins-catalog__needs">
                      {pluginInstallView(entry, [], null).needs}
                    </span>
                  ) : null}
                </span>
                <span className="card__row-detail plugins-row__description">
                  {entry.description}
                </span>
              </span>
              {entry.pluginId ? (
                <Link
                  aria-label={`Open ${entry.name}`}
                  className="btn btn--small btn--ghost"
                  to={pluginPath(entry.pluginId)}
                >
                  Installed
                </Link>
              ) : (
                <button
                  aria-label={`Install ${entry.name}`}
                  className="btn btn--small"
                  onClick={() => setAdding(entry)}
                  type="button"
                >
                  Install
                </button>
              )}
            </div>
          ))}
        </div>
      )}
      {list.nextCursor ? (
        <button className="btn" disabled={list.loadingMore} onClick={list.more} type="button">
          {list.loadingMore ? "Loading…" : "Show more"}
        </button>
      ) : null}
      {view.kind === "entries" && list.error ? (
        <button className="btn" onClick={list.reload} type="button">
          Start the list again
        </button>
      ) : null}
      <div className="card">
        {/* What the company offers is in the list above: the Home leaves the rest out of it. */}
        <AddButton
          className="card__row plugins-link-row"
          kind="plugins"
          onClick={() => setFromAddress(true)}
        >
          <span aria-hidden className="plugins-link-row__glyph">
            <Icon name="link" />
          </span>
          <span className="card__row-body">
            <span className="card__row-title">Add by address</span>
            <span className="card__row-detail">An MCP server, OpenAPI document or GraphQL API</span>
          </span>
          <Icon name="chevron-right" />
        </AddButton>
      </div>
      {fromAddress ? <InstallFromAddress onClose={() => setFromAddress(false)} /> : null}
      {adding ? (
        <InstallCatalogEntry
          entry={adding}
          onClose={() => setAdding(null)}
          onInstalled={openInstalled}
        />
      ) : null}
    </div>
  );
}

function InstallCatalogEntry({
  entry,
  onClose,
  onInstalled,
}: {
  readonly entry: PluginCatalogEntryView;
  readonly onClose: () => void;
  readonly onInstalled: (installed: Installed) => void;
}) {
  const { hostClient, snapshot } = useShell();
  const view = pluginInstallView(entry, snapshot.machines, useHereDeviceId());
  const [place, setPlace] = useState(view.places[0]?.deviceId);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const titleId = useId();
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);
  const close = () => {
    if (!pending) onClose();
  };
  return (
    <Dialog
      labelledBy={titleId}
      narrow
      onClose={close}
      title={<span id={titleId}>{view.title}</span>}
      footer={
        <>
          <button className="btn btn--ghost" disabled={pending} onClick={close} type="button">
            Cancel
          </button>
          <button
            className="btn btn--primary"
            disabled={pending || view.blocked !== null}
            onClick={() => {
              setPending(true);
              setError(null);
              void act(
                hostClient,
                {
                  label: "install this plugin",
                  done: "installed",
                  happened: "the plugin was installed",
                },
                () => installPlugin(hostClient, { kind: "catalog", catalogId: entry.id }, place),
              )
                .then((result) => {
                  if (result.status === "installed") {
                    if (open.current) onInstalled(result);
                  } else setError(result.message);
                })
                .catch((reason: unknown) => setError(failureWords(reason)))
                .finally(() => setPending(false));
            }}
            type="button"
          >
            {pending ? "Installing…" : "Install"}
          </button>
        </>
      }
    >
      <div className="plugins-install">
        <div className="settings-add-hero">
          <PluginIcon iconRef={entry.iconRef} id={entry.id} name={entry.name} size="lg" />
          <p>{entry.description}</p>
        </div>
        {view.lines.map((line) => (
          <p className="settings-footnote" key={line}>
            {line}
          </p>
        ))}
        {view.places.length > 1 ? (
          <fieldset className="settings-group rule-choices">
            <legend className="settings-group__title">Install it on</legend>
            <div className="card">
              {view.places.map(({ away, deviceId, name }) => (
                <OptionRow
                  as="radio"
                  checked={place === deviceId}
                  detail={away}
                  disabled={pending}
                  key={deviceId}
                  name="plugin-place"
                  onSelect={() => setPlace(deviceId)}
                  title={name}
                  value={deviceId}
                />
              ))}
            </div>
          </fieldset>
        ) : null}
        {view.blocked ? (
          <Notice tone="caution">
            <p>
              {view.blocked}{" "}
              <Link className="settings-link" to={devicesRoute}>
                Open Devices
              </Link>
            </p>
          </Notice>
        ) : null}
        <SettingsError message={error} />
      </div>
    </Dialog>
  );
}

const addressKinds = [
  { value: "mcp", label: "MCP server" },
  { value: "openapi", label: "OpenAPI" },
  { value: "graphql", label: "GraphQL" },
] as const;

function InstallFromAddress({ onClose }: { readonly onClose: () => void }) {
  const { hostClient } = useShell();
  const openInstalled = useOpenInstalled();
  const [kind, setKind] = useState<(typeof addressKinds)[number]["value"]>("mcp");
  const [url, setUrl] = useState("");
  const [name, setName] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const titleId = useId();
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);
  const close = () => {
    if (!pending) onClose();
  };
  const valid = /^https?:\/\/\S+$/u.test(url.trim()) && name.trim().length > 0;
  return (
    <Dialog
      labelledBy={titleId}
      onClose={close}
      title={<span id={titleId}>Add by address</span>}
      footer={
        <>
          <button className="btn btn--ghost" disabled={pending} onClick={close} type="button">
            Cancel
          </button>
          <button
            className="btn btn--primary"
            disabled={!valid || pending}
            onClick={() => {
              setPending(true);
              setError(null);
              void act(
                hostClient,
                {
                  label: "install this plugin",
                  done: "installed",
                  happened: "the plugin was installed",
                },
                () => installPlugin(hostClient, { kind, url: url.trim(), name: name.trim() }),
              )
                .then((result) => {
                  if (result.status === "installed") {
                    if (open.current) openInstalled(result);
                  } else setError(`It didn't build: ${result.message}`);
                })
                .catch((reason: unknown) => setError(failureWords(reason)))
                .finally(() => setPending(false));
            }}
            type="button"
          >
            {pending ? "Installing…" : "Install"}
          </button>
        </>
      }
    >
      <div className="plugins-form">
        <SettingsSegmented
          label="What it is"
          onChange={setKind}
          options={addressKinds}
          value={kind}
        />
        <label className="plugins-field">
          <span>Address</span>
          <input
            autoComplete="off"
            className="text-input"
            disabled={pending}
            inputMode="url"
            onChange={(event) => setUrl(event.currentTarget.value)}
            placeholder={
              kind === "mcp"
                ? "https://mcp.example.com/mcp"
                : "https://api.example.com/openapi.json"
            }
            value={url}
          />
        </label>
        <label className="plugins-field">
          <span>Name</span>
          <input
            className="text-input"
            disabled={pending}
            maxLength={120}
            onChange={(event) => setName(event.currentTarget.value)}
            placeholder="What your agents will call it"
            value={name}
          />
        </label>
        <p className="settings-footnote">
          Opensteer makes the plugin from this address. Nobody has checked it.
        </p>
        <SettingsError message={error} />
      </div>
    </Dialog>
  );
}
