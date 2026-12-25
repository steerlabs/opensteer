import { accessCopy, openDevice } from "@opensteer/client/access";
import {
  computersOff,
  macAppsNote,
  macAppsNoteKey,
  installPlugin,
  pluginCatalogListView,
  pluginCatalogReader,
  subscribePluginCatalogInvalidation,
  pluginEngineNotice,
  pluginInstallView,
  pluginView,
  readSkills,
  setSkillEnabled,
  type PluginCatalogEntryView,
  type PluginTone,
} from "@opensteer/client/plugins";
import {
  useCompany,
  useDebouncedValue,
  useHostSelector,
  usePagedList,
  usePluginEngine,
  usePluginsList,
} from "@opensteer/client/react";
import {
  companyRefuses,
  fromCompany,
  isHostRefusal,
  mutationIdempotencyKey,
  type HostClient,
  type HostSnapshot,
} from "@opensteer/client/host";
import { DeviceIdSchema } from "@opensteer/core";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { feedbackActions, presentClientIssue } from "@opensteer/client/feedback";
import { headerActions } from "../navigation-header.js";
import { settingsFooter, useScreenAction } from "../ui/client-feedback.js";
import type { ActionLineValue } from "../ui/action-line.js";
import { useHereDeviceId } from "../computers/here-device.js";
import { accessLink, detail, note, useOpenAccess } from "./access-settings.js";
import { addSection } from "./add-section.js";
import { DeploymentGate, useAttachedHost } from "./deployment-gate.js";
import { HostSettingsPage } from "./host-settings-page.js";
import { NativeSettingsPage } from "./native-settings-page.js";
import type {
  NativeSettingsRow,
  NativeSettingsSection,
  NativeSettingsTone,
} from "./native-settings-page.types.js";
import { useNoteRead } from "../ui/use-note-read.js";
import { SearchPageGate } from "./search-page-gate.js";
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

/** Settings → Plugins: every installed plugin, or those on one computer, as its page links to them. */
export function PluginsScreen({
  route,
}: StaticScreenProps<{ readonly deploymentId: string; readonly deviceId?: string }>): ReactNode {
  const { deploymentId, deviceId } = route.params;
  const host = useAttachedHost(deploymentId);
  return host ? (
    <Plugins
      deploymentId={deploymentId}
      deviceId={deviceId}
      host={host}
      key={`${deploymentId}:${deviceId ?? ""}`}
    />
  ) : (
    <DeploymentGate deploymentId={deploymentId} />
  );
}

const selectMachines = (snapshot: HostSnapshot) => snapshot.machines;

function Plugins(props: {
  readonly deploymentId: string;
  readonly deviceId: string | undefined;
  readonly host: HostClient;
}) {
  const { deploymentId, host } = props;
  const navigation = useNavigation();
  const deviceId = DeviceIdSchema.safeParse(props.deviceId).data;
  const machines = useHostSelector(host, selectMachines);
  const company = useCompany(host);
  const device = machines.find(({ id }) => id === deviceId);
  const off = computersOff(machines);
  const open = useOpenAccess(deploymentId);
  const here = useHereDeviceId(deploymentId);
  const { list, state: read } = usePluginsList(host, deviceId ? { deviceId } : {});
  const engine = usePluginEngine(host, read.engine);
  const said = useNoteRead(macAppsNoteKey(deploymentId));
  const title = device ? `Plugins on ${device.name}` : "Plugins";
  const add = useCallback(
    () => navigation.navigate("PluginCatalog", { deploymentId }),
    [deploymentId, navigation],
  );
  useLayoutEffect(
    () =>
      navigation.setOptions({
        title,
        ...headerActions({ right: { icon: "plus", label: "Add a plugin", onPress: add } }),
      }),
    [add, navigation, title],
  );
  const notice = engineSection(engine);
  const { plugins } = read;
  const sections: NativeSettingsSection[] = notice ? [notice] : [];
  if (device && deviceId && off.has(device.id))
    sections.push({
      key: "off",
      title: "",
      rows: [accessLink(openDevice({ deviceId, name: device.name }), open)],
      footer: { text: accessCopy.sourceOff(device.name) },
    });
  const macApps =
    plugins && said.read === false ? macAppsNote(plugins, { hereId: here, off, deviceId }) : null;
  if (macApps)
    sections.push({
      key: "mac-apps",
      title: "",
      rows: [
        { key: "mac-apps", kind: "text", label: macApps.text },
        { key: "dismiss", kind: "button", label: "Dismiss", onPress: said.mark },
      ],
    });
  if (read.error)
    sections.push({
      key: "error",
      title: "",
      rows: [],
      footer: {
        text: read.error,
        tone: "danger",
        link: { label: feedbackActions.tryAgain, onPress: () => void list.reload() },
      },
    });
  if (plugins === null) {
    if (!read.error && engine?.status !== "unavailable")
      sections.push({
        key: "loading",
        title: "",
        rows: [0, 1, 2].map((index) => ({
          key: String(index),
          kind: "placeholder",
          label: "Loading plugins",
        })),
      });
  } else if (plugins.length === 0)
    sections.push({
      key: "empty",
      title: "",
      rows: [
        {
          key: "empty",
          kind: "text",
          label: device ? `No plugins on ${device.name}` : "No plugins yet",
          detail: companyRefuses(company, "plugins")
            ? "Add one from the catalog."
            : "Add one from the catalog, or ask your agent to build one for you.",
        },
        { key: "catalog", kind: "button", label: "Add a plugin", symbol: "plus", onPress: add },
      ],
    });
  else
    sections.push({
      key: "installed",
      title: "",
      rows: [
        ...plugins.map((plugin): NativeSettingsRow => {
          const view = pluginView(plugin, { hereId: here, off, deviceId });
          const given = fromCompany(company, plugin);
          return {
            key: plugin.id,
            kind: "button",
            label: view.title,
            detail: detail(
              view.summary.label,
              given,
              view.description ?? (given ? null : view.facts[0]),
            ),
            ...(view.summary.tone === "attention" || view.summary.tone === "error"
              ? { tone: "attention" }
              : {}),
            opens: true,
            mark: {
              definitionId: view.icon,
              name: view.title,
              plugin: { hostClient: host, iconRef: plugin.iconRef },
            },
            onPress: () =>
              navigation.navigate("PluginDetail", { deploymentId, pluginId: plugin.id }),
          };
        }),
        ...(read.cursor
          ? [
              {
                key: "more",
                kind: "button" as const,
                label: read.loadingMore ? "Loading…" : "Show more plugins",
                disabled: read.loadingMore,
                onPress: () => void list.more(),
              },
            ]
          : []),
      ],
      ...(read.moreError
        ? { footer: { text: presentClientIssue(read.moreError).title, tone: "danger" as const } }
        : {}),
    });
  if (!deviceId)
    sections.push({
      key: "agent",
      title: "",
      rows: [
        {
          key: "accounts",
          kind: "button",
          label: "Connected accounts",
          detail: "The sign-ins and keys your plugins use",
          opens: true,
          symbol: "key",
          onPress: () => navigation.navigate("PluginAccounts", { deploymentId }),
        },
        {
          key: "skills",
          kind: "button",
          label: "Skills",
          detail: "Instructions your agent keeps in its folder",
          opens: true,
          symbol: "doc.text",
          onPress: () => navigation.navigate("PluginSkills", { deploymentId }),
        },
      ],
    });
  return (
    <HostSettingsPage
      deploymentId={deploymentId}
      host={host}
      read={plugins !== null}
      sections={sections}
    />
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
  onGone: (() => void) | undefined;
  onInstalled: (installed: Installed) => void;
}) {
  const [kind, setKind] = useState<(typeof addressKinds)[number]["value"]>("mcp");
  const [url, setUrl] = useState("");
  const [name, setName] = useState("");
  const action = usePluginAction(props.host, "install-folder", "install this plugin", "installed");
  const valid = /^https?:\/\/\S+$/u.test(url.trim()) && name.trim().length > 0;
  const busy = action.pending !== null || !!props.onGone;
  return (
    <NativeSettingsPage
      sheet={{ title: "Add by address", onClose: props.onClose, onGone: props.onGone }}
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
            {
              key: "url",
              kind: "input",
              label: "Address",
              verbatim: true,
              value: url,
              onChange: setUrl,
            },
            {
              key: "name",
              kind: "input",
              label: "What your agents will call it",
              value: name,
              onChange: setName,
            },
          ],
          footer: action.footer ?? {
            text: "Opensteer makes the plugin from the address. Nobody reviews it, so add only one you trust.",
          },
        },
        {
          key: "install",
          title: "",
          rows: [
            {
              key: "install",
              kind: "primary",
              label: busy ? "Installing…" : "Install",
              disabled: !valid || busy,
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
    <SearchPageGate deploymentId={route.params.deploymentId} />
  );
}

function Catalog({ deploymentId, host }: { deploymentId: string; host: HostClient }) {
  const navigation = useNavigation();
  const openInstalled = useOpenInstalled(deploymentId);
  const refused = companyRefuses(useCompany(host), "plugins");
  const [query, setQuery] = useState("");
  // Each pause in typing is one read of the Host, not each keystroke.
  const search = useDebouncedValue(query.trim());
  const engine = usePluginEngine(host, null);
  const list = usePagedList(
    pluginCatalogReader(host, search),
    `catalog:${search}`,
    host,
    subscribePluginCatalogInvalidation(host),
  );
  const [adding, setAdding] = useState<PluginCatalogEntryView | "address" | null>(null);
  const [installed, setInstalled] = useState<Installed | null>(null);
  const onGone = installed ? () => setAdding(null) : undefined;
  // Its page and the account it asks for come once no sheet is open: the one that installed it is
  // away, or was closed meanwhile.
  useEffect(() => {
    if (!installed || adding !== null) return;
    setInstalled(null);
    openInstalled(installed);
  }, [adding, installed, openInstalled]);
  const sections: NativeSettingsSection[] = [];
  const notice = list.loading ? engineSection(engine) : null;
  if (notice) sections.push(notice);
  const view = pluginCatalogListView(list, search);
  // A failed read is said under the list, with Try again; entries already shown stay.
  const issue = view.kind === "failed" ? view : view.kind === "entries" ? view.issue : null;
  sections.push({
    key: "catalog",
    // The bar already says Catalog.
    title: search ? `Matching “${search}”` : "",
    rows:
      view.kind === "loading"
        ? [{ key: "loading", kind: "text", label: "Loading the catalog…" }]
        : view.kind === "failed"
          ? []
          : view.kind === "empty"
            ? [{ key: "empty", kind: "text", label: view.text }]
            : [
                ...list.items.map((entry): NativeSettingsRow => {
                  const { pluginId } = entry;
                  return {
                    key: entry.id,
                    kind: "button",
                    label: entry.name,
                    detail: detail(
                      pluginId ? "Installed" : pluginInstallView(entry, [], null).needs,
                      entry.description,
                    ),
                    mark: {
                      definitionId: entry.id,
                      name: entry.name,
                      plugin: { hostClient: host, iconRef: entry.iconRef },
                    },
                    opens: true,
                    onPress: () =>
                      pluginId
                        ? navigation.navigate("PluginDetail", { deploymentId, pluginId })
                        : setAdding(entry),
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
    ...(issue
      ? {
          footer: {
            text: issue.text,
            link: issue.retry ? { label: feedbackActions.tryAgain, onPress: list.reload } : null,
          },
        }
      : {}),
  });
  // What the company offers is in the list above: the Home leaves the rest out of it.
  sections.push(
    addSection(
      {
        key: "address",
        title: "",
        rows: [
          {
            key: "address",
            kind: "button",
            label: "Add by address",
            detail: "An MCP server, OpenAPI document or GraphQL API",
            opens: true,
            symbol: "link",
            onPress: () => setAdding("address"),
          },
        ],
      },
      refused,
    ),
  );
  // Once it was listed, a search that can't be asked keeps the page and its field.
  const listed = useRef(false);
  listed.current ||= view.kind === "entries" || view.kind === "empty";
  return (
    <>
      <HostSettingsPage
        deploymentId={deploymentId}
        host={host}
        read={listed.current}
        search={{
          value: query,
          onChange: setQuery,
          prompt: "Search the catalog",
          returnsTo: "Plugins",
          title: "Catalog",
        }}
        sections={sections}
      />
      {adding === null ? null : adding === "address" ? (
        <InstallFromAddress
          host={host}
          onClose={() => setAdding(null)}
          onGone={onGone}
          onInstalled={setInstalled}
        />
      ) : (
        <InstallFromCatalog
          deploymentId={deploymentId}
          entry={adding}
          host={host}
          onClose={() => setAdding(null)}
          onGone={onGone}
          onInstalled={setInstalled}
        />
      )}
    </>
  );
}

/** What it is, where it goes and what it asks for, before the one press that installs it. */
function InstallFromCatalog(props: {
  readonly deploymentId: string;
  readonly entry: PluginCatalogEntryView;
  readonly host: HostClient;
  readonly onClose: () => void;
  readonly onGone: (() => void) | undefined;
  readonly onInstalled: (installed: Installed) => void;
}) {
  const { entry, host } = props;
  const view = pluginInstallView(
    entry,
    useHostSelector(host, selectMachines),
    useHereDeviceId(props.deploymentId),
  );
  const [place, setPlace] = useState(view.places[0]?.deviceId);
  const action = usePluginAction(host, "catalog", "install this plugin", "installed");
  const busy = action.pending !== null || !!props.onGone;
  return (
    <NativeSettingsPage
      sheet={{
        title: view.title,
        onGone: props.onGone,
        onClose: () => {
          if (action.pending === null) props.onClose();
        },
      }}
      sections={[
        {
          key: "about",
          title: "",
          rows: [
            { key: "what", kind: "text", label: entry.description },
            ...view.lines.map((line) => ({ key: line, kind: "text" as const, label: line })),
          ],
        },
        // One that is away is said even where there is nothing to choose.
        ...(view.places.length > 1 || view.places[0]?.away
          ? [
              {
                key: "place",
                title: "Install it on",
                rows: view.places.map(({ away, deviceId, name }): NativeSettingsRow => ({
                  key: deviceId,
                  kind: "choice",
                  label: name,
                  ...(away ? { detail: away } : {}),
                  selected: deviceId === place,
                  disabled: action.pending !== null,
                  onPress: () => setPlace(deviceId),
                })),
              },
            ]
          : []),
        ...(view.blocked ? [note("blocked", view.blocked)] : []),
        {
          key: "install",
          title: "",
          rows: [
            {
              key: "install",
              kind: "primary",
              label: busy ? "Installing…" : "Install",
              disabled: busy || view.blocked !== null,
              onPress: () =>
                action.run("install", async () => {
                  const result = await installPlugin(
                    host,
                    { kind: "catalog", catalogId: entry.id },
                    place,
                  );
                  if (result.status === "installed") props.onInstalled(result);
                  else action.setError(result.message);
                }),
            },
          ],
          ...(action.footer ? { footer: action.footer } : {}),
        },
      ]}
    />
  );
}

/** The skills in the agent home folder on a phone, each with its switch. */
export function PluginSkillsScreen({ route }: Params): ReactNode {
  const host = useAttachedHost(route.params.deploymentId);
  return host ? (
    <Skills deploymentId={route.params.deploymentId} host={host} key={route.params.deploymentId} />
  ) : (
    <DeploymentGate deploymentId={route.params.deploymentId} />
  );
}

function Skills({ deploymentId, host }: { deploymentId: string; host: HostClient }) {
  const read = usePluginRead(host, () => readSkills(host), "agent-home-skills", "skills");
  const action = usePluginAction(host, "agent-home-skills", "change this skill", "changed");
  // A lost response may have committed, so a retry repeats the same operation.
  const attempts = useRef(new Map<string, string>());
  const skills = read.data;
  return (
    <HostSettingsPage
      deploymentId={deploymentId}
      host={host}
      read={skills !== null}
      sections={[
        {
          key: "skills",
          title: "",
          rows: !skills
            ? [{ key: "loading", kind: "text", label: read.error ?? "Loading skills…" }]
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
                  key: skill.name,
                  kind: "toggle" as const,
                  label: skill.name,
                  ...(skill.description ? { detail: skill.description } : {}),
                  value: skill.enabled,
                  disabled: action.pending !== null,
                  onChange: (enabled: boolean) =>
                    action.run(skill.name, async () => {
                      const intent = `${skill.name}:${enabled}`;
                      const key = attempts.current.get(intent) ?? mutationIdempotencyKey("skill");
                      attempts.current.set(intent, key);
                      try {
                        await setSkillEnabled(host, skill, enabled, key);
                        attempts.current.delete(intent);
                      } catch (reason) {
                        if (isHostRefusal(reason)) attempts.current.delete(intent);
                        throw reason;
                      } finally {
                        await read.reload();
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
