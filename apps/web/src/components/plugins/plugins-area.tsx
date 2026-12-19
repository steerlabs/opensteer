import { accessCopy as words } from "@opensteer/client/access";
import { useSearchParams } from "react-router";
import { useAccessRead, AccessEditor } from "../access/editor.js";
import { DevicePlugins, PluginRulesList, PluginAccessPage } from "../access/plugins.js";
import { SettingsSelect, SettingsUnreadable } from "../settings/primitives.js";
import { act, failureWords, readWords } from "../use-action.js";
import { useId, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import {
  installPlugin,
  pluginCatalogInstalled,
  pluginCatalogListView,
  pluginCatalogReader,
  subscribePluginCatalogInvalidation,
  pluginEngineNotice,
  pluginInstalledGroups,
  pluginServerCountLabel,
  pluginStatusView,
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
import { useShell } from "../app-shell.js";
import { Dialog } from "../dialog.js";
import { Icon } from "../icon.js";
import { PluginIcon } from "../integration-icon.js";
import { LoadingRows } from "../loading-rows.js";
import { SectionHeader, SettingsError, SettingsSegmented } from "../settings/primitives.js";
import { AgentHomeSkills } from "./agent-home-skills.js";
import { PluginAccounts } from "./plugin-accounts.js";
import { PluginPage } from "./plugin-page.js";
import { pluginAccountsPath, pluginPath, pluginsPath } from "./plugin-paths.js";

export { pluginAccountsPath, pluginPath, pluginsPath };
const skillsPath = `${pluginsPath}/skills`;

/** The plugin engine's state for this Host. */
export function usePluginEngine(initial: PluginEngineStateView | null) {
  return usePluginEngineState(useShell().hostClient, initial);
}

export function EngineNotice({ engine }: { readonly engine: PluginEngineStateView | null }) {
  const notice = pluginEngineNotice(engine);
  if (!notice) return null;
  return (
    <p
      className={`notice ${notice.tone === "error" ? "notice--error" : "notice--accent plugin-engine-notice"}`}
      role="status"
    >
      {notice.tone === "progress" ? (
        <span aria-hidden className="plugin-engine-notice__dot" />
      ) : null}
      <span>
        {notice.text}
        {notice.detail ? (
          <span className="plugin-engine-notice__detail">{notice.detail}</span>
        ) : null}
      </span>
    </p>
  );
}

/**
 * Settings → Plugins. Opening it is one read of the installed list; the
 * catalog loads only when opened, and a plugin's page only when chosen.
 */
export function PluginsArea() {
  const { hostClient } = useShell();
  const [search] = useSearchParams();
  const rules = hostClient.accessRulesAvailable?.();
  const { pathname } = useLocation();
  const suffix = pathname.slice(pluginsPath.length).split("/").filter(Boolean);
  if (suffix[0] === "catalog" || suffix[0] === "add") return <PluginCatalog />;
  if (rules && suffix[0] === "installed" && suffix[1]) {
    const id = decodeURIComponent(suffix[1]);
    return (
      <AccessEditor client={hostClient} key={id}>
        {(editor) => {
          const plugin = editor.view.plugins.find((item) => item.pluginId === id);
          return plugin?.fromDevice ? (
            <PluginAccessPage editor={editor} plugin={plugin} />
          ) : (
            <PluginPage pluginId={id} editor={editor} />
          );
        }}
      </AccessEditor>
    );
  }
  if (suffix[0] === "installed" && suffix[1])
    return <PluginPage key={suffix[1]} pluginId={decodeURIComponent(suffix[1])} />;
  if (suffix[0] === "skills") return <AgentHomeSkills />;
  if (suffix[0] === "accounts") return <PluginAccounts />;
  if (rules && search.get("device")) return <DevicePlugins deviceId={search.get("device")!} />;
  return <InstalledPlugins />;
}

function InstalledPlugins() {
  const { hostClient } = useShell();
  const [search, setSearch] = useState("");
  const query = useDebouncedValue(search.trim());
  const filter = query ? { query } : {};
  const { list, state: installed } = usePluginsList(hostClient, filter);
  const engine = usePluginEngine(installed.engine);
  const [installing, setInstalling] = useState(false);
  const nav = useNavigate();
  const rules = hostClient.accessRulesAvailable?.();
  const access = useAccessRead(hostClient);
  const plugins =
    installed.plugins?.filter(
      (p) => !access.data?.plugins.some((item) => item.pluginId === p.id),
    ) ?? null;
  return (
    <div className="plugins-area">
      <SectionHeader
        title="Plugins"
        lead={
          rules
            ? words.pluginsNote
            : "Manage the plugins your agents can use and the pages they publish."
        }
        action={
          <Link className="btn btn--primary btn--small" to={`${pluginsPath}/catalog`}>
            <Icon name="plus" />
            Add
          </Link>
        }
      />
      <label className="settings-plugin-search">
        <Icon name="search" />
        <input
          aria-label="Search plugins"
          maxLength={200}
          onChange={(event) => setSearch(event.currentTarget.value)}
          placeholder="Search plugins"
          type="search"
          value={search}
        />
      </label>
      {access.issue ? <SettingsUnreadable label={words.read} onRetry={access.refresh} /> : null}
      {access.data ? (
        <>
          <SettingsSelect
            label="Filter plugins by device"
            value=""
            options={[
              { label: "All devices and accounts", value: "" },
              ...access.data.devices
                .filter(
                  (d) =>
                    d.plugins.length > 0 ||
                    access.data!.plugins.some(
                      (p) =>
                        !p.fromDevice &&
                        p.sources.some(
                          (s) => s.source.kind === "device" && s.source.deviceId === d.deviceId,
                        ),
                    ),
                )
                .map((d) => ({ value: d.deviceId, label: d.name })),
            ]}
            onChange={(id) => void nav(pluginsPath + "?device=" + encodeURIComponent(id))}
          />
          <PluginRulesList view={access.data} query={query} />
        </>
      ) : rules && !access.issue ? (
        <LoadingRows rows={4} label="Loading plugins" />
      ) : null}
      <EngineNotice engine={engine} />
      <SettingsError message={installed.error} />
      {installed.error && !plugins ? (
        <button className="btn plugins-retry" onClick={() => void list.reload()} type="button">
          Try again
        </button>
      ) : plugins === null ? (
        engine?.status === "unavailable" ? null : (
          <LoadingRows label="Loading plugins" rows={3} />
        )
      ) : rules && !plugins.length && access.data?.plugins.length ? null : query &&
        plugins.length === 0 ? (
        <p className="settings-catalog__empty">No plugins match your search.</p>
      ) : plugins.length === 0 ? (
        <div className="plugins-empty">
          <span aria-hidden className="plugins-empty__glyph">
            <Icon name="puzzle" />
          </span>
          <p className="plugins-empty__title">No plugins yet</p>
          <p className="plugins-empty__detail">
            Add one from the catalog, or ask your agent to build one for you.
          </p>
          <Link className="btn btn--primary" to={`${pluginsPath}/catalog`}>
            Browse the catalog
          </Link>
        </div>
      ) : (
        <>
          {pluginInstalledGroups(plugins).map((group) => (
            <section className="settings-group" key={group.id}>
              <h2 className="settings-group__title">{group.title}</h2>
              <ul
                aria-label={group.title}
                className={`card plugins-installed-list${group.id === "attention" ? " settings-plugin-attention" : ""}`}
                role="list"
              >
                {group.plugins.map((plugin) => (
                  <li key={plugin.id}>
                    <InstalledRow plugin={plugin} />
                  </li>
                ))}
              </ul>
            </section>
          ))}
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
      <section className="settings-group">
        <h2 className="settings-group__title">{rules ? "Accounts and skills" : "Your agent"}</h2>
        <div className="card">
          <Link className="card__row plugins-link-row" to={pluginAccountsPath}>
            <span aria-hidden className="plugins-link-row__glyph">
              <Icon name="key" />
            </span>
            <span className="card__row-body">
              <span className="card__row-title">Connected accounts</span>
              <span className="card__row-detail">
                The sign-ins and keys your plugins use, and removing them
              </span>
            </span>
            <Icon name="chevron-right" />
          </Link>
          <Link className="card__row plugins-link-row" to={skillsPath}>
            <span aria-hidden className="plugins-link-row__glyph">
              <Icon name="code" />
            </span>
            <span className="card__row-body">
              <span className="card__row-title">Skills in Agent home</span>
              <span className="card__row-detail">
                Turn the skills in your agent's folder on or off
              </span>
            </span>
            <Icon name="chevron-right" />
          </Link>
        </div>
      </section>
      <section className="settings-group">
        <h2 className="settings-group__title">Add more</h2>
        <div className="card">
          <Link className="card__row plugins-link-row" to={`${pluginsPath}/catalog`}>
            <span aria-hidden className="plugins-link-row__glyph">
              <Icon name="search" />
            </span>
            <span className="card__row-body">
              <span className="card__row-title">Browse the catalog</span>
              <span className="card__row-detail">Hundreds of services, ready to connect</span>
            </span>
            <Icon name="chevron-right" />
          </Link>
          <button
            className="card__row plugins-link-row"
            onClick={() => setInstalling(true)}
            type="button"
          >
            <span aria-hidden className="plugins-link-row__glyph">
              <Icon name="link" />
            </span>
            <span className="card__row-body">
              <span className="card__row-title">Install from an address</span>
              <span className="card__row-detail">
                An MCP server, OpenAPI document or GraphQL API
              </span>
            </span>
            <Icon name="chevron-right" />
          </button>
        </div>
      </section>
      {installing ? <InstallFromAddress onClose={() => setInstalling(false)} /> : null}
    </div>
  );
}

function InstalledRow({ plugin }: { readonly plugin: PluginSummaryView }) {
  const status = pluginStatusView(plugin);
  const computers = pluginServerCountLabel(plugin.server);
  return (
    <Link className="card__row plugins-row" to={pluginPath(plugin.id)}>
      <PluginIcon iconRef={plugin.iconRef} id={plugin.slug} name={plugin.name} />
      <span className="card__row-body">
        <span className="card__row-title">{plugin.name}</span>
        <span className="card__row-detail">
          <span className={`plugins-status plugins-status--${status.tone}`}>{status.label}</span>
          {computers ? <span className="plugins-author"> · {computers}</span> : null}
          {plugin.author === "agent" ? (
            <span className="plugins-author"> · Written by an agent</span>
          ) : null}
        </span>
      </span>
      {plugin.status !== "ready" ? (
        <span className="btn btn--small">{plugin.status === "not-built" ? "Fix" : "Connect"}</span>
      ) : (
        <Icon name="chevron-right" />
      )}
    </Link>
  );
}

function PluginCatalog() {
  const { hostClient } = useShell();
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  // Each pause in typing is one read of the Host, not each keystroke.
  const search = useDebouncedValue(query.trim());
  const { state: installed } = usePluginsList(hostClient);
  const engine = usePluginEngine(installed.engine);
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
      <SectionHeader
        title="Plugin catalog"
        lead="Browse plugins reviewed for the catalog. Connect an account to give a plugin access to it."
      />
      <label className="settings-plugin-search">
        <Icon name="search" />
        <input
          aria-label="Search the catalog"
          autoFocus
          onChange={(event) => setQuery(event.currentTarget.value)}
          placeholder="Search the catalog"
          type="search"
          value={query}
        />
      </label>
      <EngineNotice engine={list.loading ? engine : null} />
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
          {list.items.map((entry) => {
            const already = pluginCatalogInstalled(entry, installed.plugins ?? []);
            return (
              <div className="card__row plugins-catalog__row" key={entry.id} role="listitem">
                <PluginIcon iconRef={entry.iconRef} id={entry.id} name={entry.name} />
                <span className="card__row-body">
                  <span className="card__row-title">{entry.name}</span>
                  <span className="card__row-detail plugins-catalog__description">
                    {entry.description}
                  </span>
                </span>
                {already ? (
                  <span className="chip chip--ok">Installed</span>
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
            );
          })}
        </div>
      )}
      {list.nextCursor ? (
        <button className="btn" disabled={list.loadingMore} onClick={list.more} type="button">
          {list.loadingMore ? "Loading…" : "Show more"}
        </button>
      ) : null}
      {view.kind === "entries" && view.issue ? (
        <button className="btn" onClick={list.reload} type="button">
          Start the list again
        </button>
      ) : null}
      {adding ? (
        <InstallCatalogEntry
          entry={adding}
          onClose={() => setAdding(null)}
          onInstalled={(pluginId) => void navigate(pluginPath(pluginId))}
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
  readonly onInstalled: (pluginId: string) => void;
}) {
  const { hostClient } = useShell();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const titleId = useId();
  return (
    <Dialog
      labelledBy={titleId}
      narrow
      onClose={onClose}
      title={<span id={titleId}>Install {entry.name}?</span>}
      footer={
        <>
          <button className="btn btn--ghost" disabled={pending} onClick={onClose} type="button">
            Cancel
          </button>
          <button
            className="btn btn--primary"
            disabled={pending}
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
                () => installPlugin(hostClient, { kind: "catalog", catalogId: entry.id }),
              )
                .then((result) => {
                  if (result.status === "installed") onInstalled(result.pluginId);
                  else setError(result.message);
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
        <p className="settings-footnote">
          It runs sandboxed with no access to your accounts until you connect one.
          {entry.auth.length
            ? ` It connects with ${entry.auth.map(({ label }) => label.toLocaleLowerCase()).join(" or ")}.`
            : ""}
        </p>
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
  const navigate = useNavigate();
  const [kind, setKind] = useState<(typeof addressKinds)[number]["value"]>("mcp");
  const [url, setUrl] = useState("");
  const [name, setName] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const titleId = useId();
  const valid = /^https?:\/\/\S+$/u.test(url.trim()) && name.trim().length > 0;
  return (
    <Dialog
      labelledBy={titleId}
      onClose={onClose}
      title={<span id={titleId}>Install from an address</span>}
      footer={
        <>
          <button className="btn btn--ghost" disabled={pending} onClick={onClose} type="button">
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
                  if (result.status === "installed") void navigate(pluginPath(result.pluginId));
                  else setError(`It didn't build: ${result.message}`);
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
            maxLength={120}
            onChange={(event) => setName(event.currentTarget.value)}
            placeholder="What your agents will call it"
            value={name}
          />
        </label>
        <p className="settings-footnote">
          Opensteer generates the plugin's code from the address. Nobody reviews that code, so it's
          listed as written by an agent.
        </p>
        <SettingsError message={error} />
      </div>
    </Dialog>
  );
}
