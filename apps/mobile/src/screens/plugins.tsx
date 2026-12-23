import { accessCopy as words } from "@opensteer/client/access";
import { note, useAccessRead, useOpenAccess } from "./access-settings.js";
import { pluginListSection } from "./plugin-access-sections.js";
import {
  installPlugin,
  pluginCatalogInstalled,
  pluginCatalogListView,
  pluginCatalogReader,
  subscribePluginCatalogInvalidation,
  pluginEngineNotice,
  pluginInstalledGroups,
  pluginServerCountLabel,
  agentHomeSkills,
  pluginStatusView,
  type PluginCatalogEntryView,
  type PluginTone,
} from "@opensteer/client/plugins";
import {
  useDebouncedValue,
  usePagedList,
  usePluginEngine,
  usePluginsList,
} from "@opensteer/client/react";
import {
  isHostRefusal,
  mutationIdempotencyKey,
  unwrapRpcResult,
  type HostClient,
} from "@opensteer/client/host";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useRef, useState, type ReactNode } from "react";
import { clientIssueActions, presentClientIssue } from "@opensteer/client/feedback";
import { settingsFooter, useScreenAction } from "../ui/client-feedback.js";
import type { ActionLineValue } from "../ui/action-line.js";
import { confirm } from "./confirm.js";
import { DeploymentGate, useAttachedHost } from "./deployment-gate.js";
import { NativeSettingsPage } from "./native-settings-page.js";
import type {
  NativeSettingsRow,
  NativeSettingsSection,
  NativeSettingsTone,
} from "./native-settings-page.types.js";
import { usePluginRead } from "./use-plugin-read.js";

type Params = StaticScreenProps<{ readonly deploymentId: string }>;

export const pluginTone: Record<PluginTone, NativeSettingsTone> = {
  ok: "good",
  attention: "attention",
  muted: "neutral",
  error: "bad",
};

/** Keeps one pending control for a settings section; the shared action owns its outcome. */
export function usePluginAction(
  host: HostClient,
  scope: string,
  label = "change this",
  done = "changed",
) {
  const busy = useRef(false);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const action = useScreenAction(host, `plugin:${scope}`, {
    label,
    done,
    execute: (operation: () => Promise<unknown>) => operation(),
  });
  const run = (key: string, operation: () => Promise<unknown>) => {
    if (busy.current) return;
    busy.current = true;
    setPending(key);
    setError(null);
    action.dismiss();
    void action.run(operation).finally(() => {
      busy.current = false;
      setPending(null);
    });
  };
  const line: ActionLineValue | null = error
    ? { key: `plugin:${scope}:validation`, text: error, tone: "danger" }
    : action.line;
  return {
    pending,
    error: line?.text ?? null,
    line,
    footer: settingsFooter(line),
    outcome: action.state.outcome,
    run,
    setError,
  };
}

export function engineSection(
  engine: ReturnType<typeof usePluginEngine>,
): NativeSettingsSection | null {
  const notice = pluginEngineNotice(engine);
  return notice
    ? {
        key: "engine",
        title: "Plugins",
        rows: [
          {
            key: "engine",
            kind: "status",
            tone: notice.tone === "error" ? "bad" : "attention",
            label: notice.text,
            ...(notice.detail ? { detail: notice.detail } : {}),
          },
        ],
      }
    : null;
}

/**
 * Settings → Plugins on a phone: every plugin, whether it has a page, a server or neither. Opening
 * it is one read of the installed list's first page; the catalog loads only when opened.
 */
export function PluginsScreen({ route }: Params): ReactNode {
  const host = useAttachedHost(route.params.deploymentId);
  return host ? (
    <Plugins deploymentId={route.params.deploymentId} host={host} key={route.params.deploymentId} />
  ) : (
    <DeploymentGate deploymentId={route.params.deploymentId} />
  );
}

function Plugins({ deploymentId, host }: { deploymentId: string; host: HostClient }) {
  const navigation = useNavigation();
  const openInstalled = useOpenInstalled(deploymentId);
  // Every plugin, whether it has a page, a server or neither.
  const { list, state: read } = usePluginsList(host);
  const access = useAccessRead(host);
  const openAccess = useOpenAccess(deploymentId);
  const loaded = read.engine !== null;
  const engine = usePluginEngine(host, read.engine);
  const [adding, setAdding] = useState(false);
  const sections: NativeSettingsSection[] = [];
  const notice = engineSection(engine);
  if (notice) sections.push(notice);
  if (read.error && !loaded)
    sections.push({
      key: "error",
      title: "Plugins",
      rows: [
        { key: "error", kind: "status", tone: "bad", label: read.error },
        {
          key: "retry",
          kind: "button",
          label: "Try again",
          onPress: () => void list.reload(),
        },
      ],
    });
  const listed = new Set(access.view?.plugins.map((p) => p.pluginId));
  const plugins = read.plugins?.filter((p) => !listed.has(p.id)) ?? null;
  if (access.available) {
    sections.push(note("intro", words.pluginsNote), ...access.status);
    if (access.view?.plugins.length) {
      const group = pluginListSection(access.view, openAccess);
      const byId = new Map(read.plugins?.map((p) => [p.id, p]));
      sections.push({
        ...group,
        rows: group.rows.map((row) => {
          const installed = byId.get(row.key);
          if (!installed || row.kind !== "button") return row;
          return {
            ...row,
            mark: {
              definitionId: installed.slug,
              name: installed.name,
              plugin: { hostClient: host, iconRef: installed.iconRef },
            },
            detail: [
              row.detail,
              installed.status === "ready" ? null : pluginStatusView(installed).label,
              installed.hasPage ? "Page" : null,
              installed.server ? "Server" : null,
              installed.author === "agent" ? "Written by an agent" : null,
            ]
              .filter(Boolean)
              .join(" · "),
          };
        }),
      });
    }
  }
  if ((!loaded && !read.error) || (loaded && plugins === null && engine?.status !== "unavailable"))
    sections.push({
      key: "loading",
      title: "Plugins",
      rows: [{ key: "loading", kind: "text", label: "Loading plugins…" }],
    });
  else if (plugins?.length === 0 && (!access.available || access.view?.plugins.length === 0))
    sections.push({
      key: "empty",
      title: "Plugins",
      rows: [
        {
          key: "empty",
          kind: "text",
          label: "No plugins yet",
          detail: "Add one from the catalog, or ask your agent to build one for you.",
        },
      ],
    });
  for (const group of pluginInstalledGroups(
    access.available && !access.view && !access.failed ? [] : (plugins ?? []),
  ))
    sections.push({
      key: group.id,
      title: group.title,
      rows: group.plugins.map((plugin) => {
        const status = pluginStatusView(plugin);
        return {
          key: plugin.id,
          kind: "button",
          label: plugin.name,
          detail: [
            access.available && plugin.status === "ready" ? words.missing : status.label,
            plugin.hasPage ? "Page" : null,
            plugin.server ? (pluginServerCountLabel(plugin.server) ?? "Server") : null,
            plugin.author === "agent" ? "Written by an agent" : null,
          ]
            .filter(Boolean)
            .join(" · "),
          opens: true,
          mark: {
            definitionId: plugin.slug,
            name: plugin.name,
            plugin: { hostClient: host, iconRef: plugin.iconRef },
          },
          onPress: () => navigation.navigate("PluginDetail", { deploymentId, pluginId: plugin.id }),
        } satisfies NativeSettingsRow;
      }),
    });
  if (read.cursor)
    sections.push({
      key: "more",
      title: "",
      rows: [
        {
          key: "more",
          kind: "button",
          label: read.loadingMore ? "Loading…" : "Show more plugins",
          disabled: read.loadingMore,
          onPress: () => void list.more(),
        },
      ],
      ...(read.moreError
        ? {
            footer: {
              text: presentClientIssue(read.moreError).title,
              tone: "danger" as const,
            },
          }
        : {}),
    });
  sections.push({
    key: "add",
    title: "Add more",
    rows: [
      {
        key: "catalog",
        kind: "button",
        label: "Browse the catalog",
        detail: "Hundreds of services, ready to connect",
        opens: true,
        symbol: "magnifyingglass",
        onPress: () => navigation.navigate("PluginCatalog", { deploymentId }),
      },
      {
        key: "address",
        kind: "button",
        label: "Install from an address",
        detail: "An MCP server, OpenAPI document or GraphQL API",
        opens: true,
        symbol: "link",
        onPress: () => setAdding(true),
      },
    ],
  });
  sections.push({
    key: "agent",
    title: "Accounts and skills",
    rows: [
      {
        key: "accounts",
        kind: "button",
        label: "Connected accounts",
        detail: "The sign-ins and keys your plugins use, and removing them",
        opens: true,
        symbol: "key",
        onPress: () => navigation.navigate("PluginAccounts", { deploymentId }),
      },
      {
        key: "skills",
        kind: "button",
        label: "Skills in Agent home",
        detail: "Turn the skills in your agent's folder on or off",
        opens: true,
        symbol: "doc.text",
        onPress: () => navigation.navigate("PluginSkills", { deploymentId }),
      },
    ],
  });
  return (
    <>
      <NativeSettingsPage sections={sections} />
      {adding ? (
        <InstallFromAddress
          host={host}
          onClose={() => setAdding(false)}
          onInstalled={(installed) => {
            setAdding(false);
            openInstalled(installed);
          }}
        />
      ) : null}
    </>
  );
}

const addressKinds = [
  { value: "mcp", label: "MCP" },
  { value: "openapi", label: "OpenAPI" },
  { value: "graphql", label: "GraphQL" },
] as const;

function InstallFromAddress(props: {
  host: HostClient;
  onClose: () => void;
  onInstalled: (installed: Installed) => void;
}) {
  const [kind, setKind] = useState<(typeof addressKinds)[number]["value"]>("mcp");
  const [url, setUrl] = useState("");
  const [name, setName] = useState("");
  const action = usePluginAction(props.host, "install-folder", "install this plugin", "installed");
  const valid = /^https?:\/\/\S+$/u.test(url.trim()) && name.trim().length > 0;
  return (
    <NativeSettingsPage
      sheet={{ title: "Install from an address", onClose: props.onClose }}
      sections={[
        {
          key: "what",
          title: "What it is",
          rows: [
            {
              key: "kind",
              kind: "chips",
              label: "Kind",
              value: kind,
              choices: addressKinds,
              onChange: (value) => setKind(value as typeof kind),
            },
            { key: "url", kind: "input", label: "Address", value: url, onChange: setUrl },
            {
              key: "name",
              kind: "input",
              label: "What your agents will call it",
              value: name,
              onChange: setName,
            },
          ],
          footer: action.footer ?? {
            text: "Opensteer generates the plugin's code from the address. Nobody reviews that code, so it's listed as written by an agent.",
          },
        },
        {
          key: "install",
          title: "",
          rows: [
            {
              key: "install",
              kind: "primary",
              label: action.pending ? "Installing…" : "Install",
              disabled: !valid || action.pending !== null,
              onPress: () =>
                action.run("install", async () => {
                  const result = await installPlugin(props.host, {
                    kind,
                    url: url.trim(),
                    name: name.trim(),
                  });
                  if (result.status === "installed") props.onInstalled(result);
                  else action.setError(`It didn't build: ${result.message}`);
                }),
            },
          ],
        },
      ]}
    />
  );
}

type Installed = Extract<
  Awaited<ReturnType<typeof installPlugin>>,
  { readonly status: "installed" }
>;
/** A plugin just installed opens on its page, with the account it needs asked for over it. */
function useOpenInstalled(deploymentId: string) {
  const navigation = useNavigation();
  return ({ needs, pluginId }: Installed) => {
    navigation.navigate("PluginDetail", { deploymentId, pluginId });
    if (needs) navigation.navigate("PluginConnect", { deploymentId, installed: true, ...needs });
  };
}

/** The catalog, paged by the Host for one search at a time. */
export function PluginCatalogScreen({ route }: Params): ReactNode {
  const host = useAttachedHost(route.params.deploymentId);
  return host ? (
    <Catalog deploymentId={route.params.deploymentId} host={host} />
  ) : (
    <DeploymentGate deploymentId={route.params.deploymentId} />
  );
}

function Catalog({ deploymentId, host }: { deploymentId: string; host: HostClient }) {
  const openInstalled = useOpenInstalled(deploymentId);
  const [query, setQuery] = useState("");
  // Each pause in typing is one read of the Host, not each keystroke.
  const search = useDebouncedValue(query.trim());
  const installed = usePluginsList(host).state;
  const engine = usePluginEngine(host, installed.engine);
  const list = usePagedList(
    pluginCatalogReader(host, search),
    `catalog:${search}`,
    host,
    subscribePluginCatalogInvalidation(host),
  );
  const action = usePluginAction(host, "catalog", "install this plugin", "installed");
  const install = (entry: PluginCatalogEntryView) =>
    confirm({
      title: `Install ${entry.name}?`,
      message: "It runs sandboxed with no access to your accounts until you connect one.",
      confirm: "Install",
      onConfirm: () =>
        action.run(`install:${entry.id}`, async () => {
          const result = await installPlugin(host, { kind: "catalog", catalogId: entry.id });
          if (result.status === "installed") openInstalled(result);
          else action.setError(result.message);
        }),
    });
  const sections: NativeSettingsSection[] = [];
  const notice = list.loading ? engineSection(engine) : null;
  if (notice) sections.push(notice);
  if (action.error)
    sections.push({
      key: "error",
      title: "Catalog",
      rows: [{ key: "error", kind: "status", tone: "bad", label: action.error }],
    });
  const view = pluginCatalogListView(list, search);
  // A failed read is said under the list, with Try again; entries already shown stay.
  const issue = view.kind === "failed" ? view : view.kind === "entries" ? view.issue : null;
  sections.push({
    key: "catalog",
    title: search ? `Matching “${search}”` : "Catalog",
    rows:
      view.kind === "loading"
        ? [{ key: "loading", kind: "text", label: "Loading the catalog…" }]
        : view.kind === "failed"
          ? []
          : view.kind === "empty"
            ? [{ key: "empty", kind: "text", label: view.text }]
            : [
                ...list.items.map((entry): NativeSettingsRow => {
                  const already = pluginCatalogInstalled(entry, installed.plugins ?? []);
                  return {
                    key: entry.id,
                    kind: "button",
                    label: entry.name,
                    detail: already ? `Installed · ${entry.description}` : entry.description,
                    mark: {
                      definitionId: entry.id,
                      name: entry.name,
                      plugin: { hostClient: host, iconRef: entry.iconRef },
                    },
                    disabled: already || action.pending !== null,
                    onPress: () => install(entry),
                  };
                }),
                ...(list.nextCursor
                  ? [
                      {
                        key: "more",
                        kind: "button" as const,
                        label: list.loadingMore ? "Loading…" : "Show more",
                        disabled: list.loadingMore,
                        onPress: list.more,
                      },
                    ]
                  : []),
              ],
    footer: issue
      ? {
          text: issue.text,
          link: issue.retry ? { label: clientIssueActions.tryAgain, onPress: list.reload } : null,
        }
      : {
          text: "Browse plugins reviewed for the catalog. Connect an account to give a plugin access to it.",
        },
  });
  return (
    <NativeSettingsPage
      search={{
        value: query,
        onChange: setQuery,
        prompt: "Search the catalog",
        returnsTo: "Plugins",
        title: "Catalog",
      }}
      sections={sections}
    />
  );
}

/** The skills in the agent home folder on a phone, each with its switch. */
export function PluginSkillsScreen({ route }: Params): ReactNode {
  const host = useAttachedHost(route.params.deploymentId);
  return host ? (
    <Skills host={host} key={route.params.deploymentId} />
  ) : (
    <DeploymentGate deploymentId={route.params.deploymentId} />
  );
}

function Skills({ host }: { host: HostClient }) {
  const overview = usePluginRead(
    host,
    () => host.rpc["plugins.overview.get"]({}).then(unwrapRpcResult),
    "agent-home-skills",
    "skills",
  );
  const action = usePluginAction(host, "agent-home-skills", "change this skill", "changed");
  // A lost response may have committed, so a retry repeats the same operation.
  const attempts = useRef(new Map<string, string>());
  const skills = overview.data ? agentHomeSkills(overview.data.rows) : null;
  return (
    <NativeSettingsPage
      sections={[
        {
          key: "skills",
          title: "Skills in Agent home",
          rows: !skills
            ? [
                {
                  key: "loading",
                  kind: "text",
                  label: overview.error ?? "Loading skills…",
                },
              ]
            : skills.length === 0
              ? [
                  {
                    key: "none",
                    kind: "text",
                    label: "No skills yet",
                    detail:
                      "Your agent adds them to its folder when you ask it to remember how to do something.",
                  },
                ]
              : skills.map((skill) => ({
                  key: skill.target.fullName,
                  kind: "toggle" as const,
                  label: skill.title,
                  ...(skill.description ? { detail: skill.description } : {}),
                  value: skill.placement.enabled,
                  disabled: action.pending !== null || !skill.permissions.canEnable,
                  onChange: (enabled: boolean) =>
                    action.run(skill.target.fullName, async () => {
                      const intent = `${skill.target.fullName}:${enabled}`;
                      const key = attempts.current.get(intent) ?? mutationIdempotencyKey("skill");
                      attempts.current.set(intent, key);
                      try {
                        await host.dispatch({
                          type: "settings.plugin.enabled.set",
                          idempotencyKey: key,
                          target: skill.target,
                          expectedRevision: skill.placement.revision,
                          enabled,
                        });
                        attempts.current.delete(intent);
                      } catch (reason) {
                        if (isHostRefusal(reason)) attempts.current.delete(intent);
                        throw reason;
                      } finally {
                        await overview.reload();
                      }
                    }),
                })),
          footer: action.footer ?? {
            text: "Instructions your agent reads from its folder. Off keeps one from your agent.",
          },
        },
      ]}
    />
  );
}
