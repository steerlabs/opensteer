import { accessCopy as words, type PluginSource } from "@opensteer/client/access";
import { useConnectedAgents } from "@opensteer/client/react";
import { missingAccess, note, useAccessSettings, useOpenAccess } from "./access-settings.js";
import { pluginSections } from "./plugin-access-sections.js";
import { usePhonePluginRows } from "../iphone-apps/phone-plugin-rows.js";
import { useHereDeviceId } from "../computers/here-device.js";
import {
  pluginEmptyToolsText,
  configurePluginSchedule,
  pluginAccountDetail,
  type ConnectedAccountView,
  pluginAccessChoices,
  accountAccessRows,
  linkedUserAccounts,
  selectedAccountsNote,
  allAccountsNote,
  type AccountChoice,
  pluginAuthorText,
  pluginBackgroundNotice,
  pluginInputContent,
  pluginInputForm,
  pluginRequirementIssue,
  pluginScheduleSkipped,
  pluginScheduleText,
  pluginScheduledRunLabel,
  pluginStatusView,
  pluginWebhookSetupCompletion,
  pluginWebhookSetupForm,
  pluginWebhookStatusText,
  pluginWorkflowRunLabel,
  pluginWorkflowRunLive,
  pluginSkillsReader,
  pluginToolsReader,
  pluginVersionsReader,
  readPluginWebhookSetup,
  removePlugin,
  removePluginWebhook,
  completePluginWebhookSetup,
  confirmPluginWebhookRemoval,
  setPluginAccess,
  setPluginAccountAccess,
  startPluginWorkflow,
  stopPluginWorkflow,
  unlinkPluginAccount,
  type InstalledPluginView,
  type PluginAccess,
} from "@opensteer/client/plugins";
import {
  useHostSelector,
  usePlugin,
  usePluginEngine,
  usePluginScheduleRuns,
  usePluginSection,
  usePluginWorkflowRuns,
} from "@opensteer/client/react";
import { presentClientIssue, type ClientIssue } from "@opensteer/client/feedback";
import {
  devicePermissionsOf,
  mutationIdempotencyKey,
  type HostClient,
  type HostSnapshot,
} from "@opensteer/client/host";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import * as Clipboard from "expo-clipboard";
import { useCallback, useLayoutEffect, useState, type ReactNode } from "react";
import { Alert } from "react-native";
import { AppFrame } from "../thread/app-frame.js";
import { ConversationLinksProvider } from "../thread/conversation-links.js";
import { Sheet } from "../ui/sheet.js";
import { confirmDestructive } from "./confirm.js";
import { DeploymentGate, useAttachedHost } from "./deployment-gate.js";
import { NativeSettingsPage } from "./native-settings-page.js";
import type { NativeSettingsRow, NativeSettingsSection } from "./native-settings-page.types.js";
import { pluginFormRows, type PluginFormAnswers } from "./plugin-form-rows.js";
import { usePluginServerSections } from "./plugin-server-sections.js";
import { usePluginShareSections } from "./plugin-share-sections.js";
import { EditPluginAccount } from "./plugin-accounts.js";
import { engineSection, pluginTone, usePluginAction } from "./plugins.js";
import { usePluginRead } from "./use-plugin-read.js";
import { addressDetail } from "../ui/sentence-parts.js";

type Workflow = NonNullable<InstalledPluginView["workflows"]>[number];
const when = (value: string) =>
  new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

const selectMachines = (snapshot: HostSnapshot) => snapshot.machines;

/** One plugin, the same sections as on a computer, in the phone's settings rows. */
export function PluginDetailScreen({
  route,
}: StaticScreenProps<{
  readonly deploymentId: string;
  readonly pluginId: string;
  readonly webhookId?: string;
  readonly source?: PluginSource;
}>): ReactNode {
  const host = useAttachedHost(route.params.deploymentId);
  return host ? (
    <PluginPage
      source={route.params.source}
      deploymentId={route.params.deploymentId}
      host={host}
      key={JSON.stringify([route.params.pluginId, route.params.webhookId])}
      initialWebhook={route.params.webhookId ?? null}
      pluginId={route.params.pluginId}
    />
  ) : (
    <DeploymentGate deploymentId={route.params.deploymentId} />
  );
}

export function PluginPage(props: {
  deploymentId: string;
  host: HostClient;
  pluginId: string;
  initialWebhook: string | null;
  source: PluginSource | undefined;
}) {
  const { host, pluginId, deploymentId } = props;
  const { available, editor, status } = useAccessSettings(host, "plugin:" + pluginId);
  const agents = useConnectedAgents(available ? host : null);
  const [expanded, expand] = useState<string | null>();
  const open = useOpenAccess(deploymentId);
  const localRows = usePhonePluginRows(deploymentId, pluginId);
  const here = useHereDeviceId(deploymentId);
  const machines = useHostSelector(host, selectMachines);
  const plugin = editor?.view.plugins.find((p) => p.pluginId === pluginId);
  const navigation = useNavigation();
  const name = plugin?.name;
  useLayoutEffect(() => {
    if (name) navigation.setOptions({ title: name });
  }, [navigation, name]);
  if (available && !editor && status.some((s) => s.key === "access-loading"))
    return <NativeSettingsPage sections={status} />;
  const sections = [...status];
  if (editor && plugin) {
    sections.push(
      ...pluginSections(editor, plugin, open, {
        source: props.source,
        expanded,
        expand,
        connections: agents.connections ?? undefined,
        localRows,
        here,
        permissionsOf: (deviceId) => {
          const machine = machines?.find((entry) => entry.id === deviceId);
          return machine ? devicePermissionsOf(machine) : null;
        },
      }),
    );
    if (agents.readFailed)
      sections.push({
        key: "who-error",
        title: "",
        rows: [],
        footer: {
          text: "Couldn’t refresh connected agents.",
          tone: "danger",
          link: { label: "Try again", onPress: () => void agents.refresh?.() },
        },
      });
  } else if (editor) sections.push(missingAccess());
  if (plugin?.fromDevice)
    return (
      <NativeSettingsPage
        sections={[
          {
            key: "about",
            title: "",
            rows: [],
            footer: { text: words.comesWith(plugin.sources.length) },
          },
          ...sections,
        ]}
      />
    );
  return (
    <PluginDetail
      {...props}
      accessSections={available ? sections : null}
      accessName={plugin?.name}
    />
  );
}

function PluginDetail(props: {
  accessSections: NativeSettingsSection[] | null;
  accessName: string | undefined;
  deploymentId: string;
  host: HostClient;
  pluginId: string;
  initialWebhook: string | null;
}) {
  const { deploymentId, host, pluginId } = props;
  const navigation = useNavigation();
  const { plugin: data, error, retry } = usePlugin(host, pluginId);
  const readFailure: NativeSettingsSection[] = error
    ? [
        {
          key: "plugin-read",
          title: "",
          rows: [
            { key: "error", kind: "status", tone: "bad", label: presentClientIssue(error).title },
            { key: "retry", kind: "button", label: "Try again", onPress: retry },
          ],
        },
      ]
    : [];
  const engine = usePluginEngine(host, null);
  const action = usePluginAction(host, `detail:${pluginId}`);
  const [access, setAccess] = useState<PluginAccess | null>(null);
  const [starting, setStarting] = useState<Workflow | null>(null);
  const [pageOpen, setPageOpen] = useState(false);
  const closePage = useCallback(() => setPageOpen(false), []);
  const [webhook, setWebhook] = useState(props.initialWebhook);
  const [editing, setEditing] = useState<ConnectedAccountView | null>(null);
  const [naming, setNaming] = useState(false);
  const runs = usePluginScheduleRuns(host, pluginId);
  const workflowRuns = usePluginWorkflowRuns(host, pluginId);
  // The detail sends the first few of each; the rest page from the Host once asked for.
  const version = data?.plugin.activeVersion;
  const tools = usePluginSection(
    data?.tools ?? [],
    data?.toolCount ?? 0,
    pluginToolsReader(host, pluginId),
    `tools:${pluginId}:${version}`,
    host,
  );
  const skills = usePluginSection(
    data?.skills ?? [],
    data?.skillCount ?? 0,
    pluginSkillsReader(host, pluginId),
    `skills:${pluginId}:${version}`,
    host,
  );
  const versions = usePluginSection(
    data?.versions ?? [],
    data?.versionCount ?? 0,
    pluginVersionsReader(host, pluginId),
    `versions:${pluginId}:${version}`,
    host,
  );
  const scheduleSection: NativeSettingsSection | null =
    data?.schedules.length || runs.pending.length || runs.recent.length || runs.error
      ? {
          key: "schedules",
          title: "Schedules",
          rows: [
            ...(data?.schedules ?? []).flatMap((schedule): NativeSettingsRow[] => {
              const settings = schedule.settings;
              const enabled = settings?.enabled ?? false;
              return [
                {
                  key: schedule.name,
                  kind: "toggle",
                  label: schedule.name,
                  detail: [
                    pluginScheduleText(schedule.timing),
                    enabled && settings?.nextAt ? `next ${when(settings.nextAt)}` : null,
                    settings?.running ? "running now" : null,
                    pluginScheduleSkipped(schedule, data?.requirements ?? []),
                  ]
                    .filter(Boolean)
                    .join(" · "),
                  value: enabled,
                  disabled: action.pending !== null,
                  onChange: (on) =>
                    action.run(`schedule:${schedule.name}`, () =>
                      configurePluginSchedule(host, {
                        pluginId: pluginId,
                        schedule: schedule.name,
                        enabled: on,
                      }),
                    ),
                },
              ];
            }),
            ...runs.pending.flatMap((run): NativeSettingsRow[] => [
              {
                key: `${run.id}:what`,
                kind: "status",
                tone: "attention",
                label: `${run.schedule} is waiting for you${run.expiresAt ? ` until ${when(run.expiresAt)}` : ""}`,
                detail: `${run.approval ? `It wants to run ${run.approval.tool} with exactly:\n${JSON.stringify(run.approval.arguments, null, 2)}\n` : ""}Answer it in Tasks.`,
              },
            ]),
            ...(runs.more
              ? [
                  {
                    key: "more-approvals",
                    kind: "button" as const,
                    label: "Show more approvals",
                    disabled: runs.loadingMore,
                    onPress: () => void runs.showMore(),
                  },
                ]
              : []),
            ...runs.recent.map((run) => ({
              key: run.id,
              kind: "text" as const,
              label: run.schedule,
              detail: `${pluginScheduledRunLabel(run)}${run.scheduledAt ? ` · ${when(run.scheduledAt)}` : ""}`,
            })),
            ...runReadRows("schedule-runs", runs.error, runs.loaded, () => void runs.reload()),
          ],
        }
      : null;
  const server = usePluginServerSections({
    host,
    deploymentId,
    pluginId,
    name: data?.plugin.name ?? "this plugin",
    server: data?.server ?? null,
    version: data?.plugin.version ?? null,
  });
  const sharing = usePluginShareSections({
    host,
    plugin: data ?? {
      plugin: { id: pluginId, name: "", version: null },
      share: null,
      hosted: null,
      server: null,
    },
  });
  if (!data) {
    const notice = engineSection(engine);
    return (
      <NativeSettingsPage
        sections={[
          ...(props.accessName ? [note("about", words.installed)] : []),
          ...(props.accessSections ?? []),
          ...(notice ? [notice] : []),
          ...(scheduleSection ? [scheduleSection] : []),
          ...(error
            ? props.accessName && error.reason === "not_found"
              ? []
              : readFailure
            : [
                {
                  key: "loading",
                  title: "",
                  rows: [{ key: "loading", kind: "text", label: "Loading plugin…" }],
                } satisfies NativeSettingsSection,
              ]),
        ]}
      />
    );
  }
  const { plugin } = data;
  const status = pluginStatusView(plugin);
  const active = data.versions.find((version) => version.active);
  const current = action.pending === "access" ? (access ?? plugin.access) : plugin.access;
  const canEditAccounts = host.pluginAccountAccessAvailable?.();
  const selected = canEditAccounts ? plugin.accountAccess : undefined;
  const accountRows = canEditAccounts ? accountAccessRows(linkedUserAccounts(data), selected) : [];
  const saveAccounts = (next: NonNullable<typeof selected> | null) =>
    action.run("accounts", () => setPluginAccountAccess(host, data, next));
  const sections: NativeSettingsSection[] = [
    ...readFailure,
    {
      key: "about",
      title: plugin.name,
      rows: [
        {
          key: "status",
          kind: "status",
          tone:
            plugin.status === "not-built"
              ? "bad"
              : status.tone === "attention"
                ? "attention"
                : pluginTone[status.tone],
          label:
            plugin.status === "not-built"
              ? "This plugin has no working version. Ask your agent to fix it, or use an earlier version below."
              : status.tone === "attention"
                ? `Connect an account below before agents can use ${plugin.name}.`
                : props.accessSections
                  ? words.installed
                  : status.label,
          detail: [
            pluginAuthorText(plugin.author),
            active?.createdAt ? `version from ${when(active.createdAt)}` : null,
          ]
            .filter(Boolean)
            .join(" · "),
        },
        ...(pluginBackgroundNotice(data)
          ? [
              {
                key: "background",
                kind: "status" as const,
                tone: "attention" as const,
                label: pluginBackgroundNotice(data)!,
              },
            ]
          : []),
        ...(data.importWarnings?.length
          ? data.importWarnings.map((warning, index) => ({
              key: `import-warning:${index}`,
              kind: "status" as const,
              tone: "attention" as const,
              label: "Operation left out of this import",
              detail: warning,
            }))
          : []),
        {
          key: "rename",
          kind: "button" as const,
          label: "Rename",
          detail: plugin.name,
          opens: true,
          disabled: action.pending !== null,
          onPress: () => setNaming(true),
        },
        ...(data.page
          ? [
              {
                key: "page",
                kind: "button" as const,
                label: "Open page",
                ...(data.page.unavailable ? { detail: data.page.unavailable } : {}),
                disabled: Boolean(data.page.unavailable),
                opens: true,
                onPress: () => setPageOpen(true),
              },
            ]
          : []),
      ],
      ...(action.footer ? { footer: action.footer } : {}),
    },
    ...(props.accessSections ?? [
      {
        key: "access",
        title: "Agent access",
        rows: [
          {
            key: "access",
            kind: "chips",
            label: "Agents may use",
            disabled: action.pending !== null,
            value: current,
            choices: pluginAccessChoices,
            onChange: (value) => {
              const next = value as PluginAccess;
              setAccess(next);
              action.run("access", () => setPluginAccess(host, plugin.id, next));
            },
          },
          ...(current === "all"
            ? accountRows.map((row): NativeSettingsRow => ({
                key: "access-" + row.id,
                kind: "chips",
                label: row.label,
                menu: true,
                disabled: action.pending !== null,
                value: row.value,
                choices: row.choices,
                onChange: (value) => saveAccounts(row.change(value as AccountChoice)),
              }))
            : []),
          ...(current === "all" && selected
            ? [
                {
                  key: "all-accounts",
                  kind: "button" as const,
                  label: "Allow all current and future accounts",
                  disabled: action.pending !== null,
                  onPress: () => saveAccounts(null),
                },
              ]
            : []),
        ],
        footer: {
          text: [
            pluginAccessChoices.find(({ value }) => value === current)!.detail,
            current === "all" &&
              (selected ? selectedAccountsNote : accountRows.length ? allAccountsNote : null),
            current === "all" &&
              data.requirements.some((r) => r.scope === "app") &&
              "Accounts used by the plugin itself are shared with anyone who can run it.",
          ]
            .filter(Boolean)
            .join(" "),
        },
      } satisfies NativeSettingsSection,
    ]),
    ...server.sections,
    ...sharing.sections,
  ];
  if (data.requirements.length)
    sections.push({
      key: "accounts",
      title: "Connected accounts",
      rows: data.requirements.flatMap((requirement): NativeSettingsRow[] => {
        const target = {
          pluginId: plugin.id,
          requirement: requirement.name,
          scope: requirement.scope,
        };
        const issue = pluginRequirementIssue(requirement);
        const connect = () => navigation.navigate("PluginConnect", { deploymentId, ...target });
        return [
          {
            key: `${requirement.scope}:${requirement.name}`,
            kind: "button",
            label: requirement.links.length
              ? issue
                ? `Review ${requirement.providerName}`
                : requirement.cardinality === "many"
                  ? `Add a ${requirement.providerName} account`
                  : `Change ${requirement.providerName} account`
              : `Connect ${requirement.providerName}`,
            detail:
              issue ??
              (requirement.cardinality === "many" ? "Any number of accounts" : "One account"),
            opens: true,
            disabled: !requirement.consent,
            onPress: connect,
          },
          ...requirement.links.map((link) => ({
            key: `${requirement.name}:${link.account.id}`,
            kind: "button" as const,
            label: link.account.label,
            detail: link.current
              ? pluginAccountDetail(link.account) || "Linked"
              : "Needs review: the plugin changed what it asks for",
            disabled: action.pending !== null,
            onPress: connect,
            actions: [
              ...(canEditAccounts
                ? [{ label: "Edit", onPress: () => setEditing(link.account) }]
                : []),
              {
                label: "Unlink",
                destructive: true,
                onPress: () =>
                  action.run(`unlink:${link.account.id}`, () =>
                    unlinkPluginAccount(host, target, link.account.id),
                  ),
              },
            ],
          })),
        ];
      }),
    });
  const emptyTools = pluginEmptyToolsText(data);
  sections.push({
    key: "tools",
    title: data.toolCount ? `Tools · ${data.toolCount}` : "Tools",
    rows: emptyTools
      ? [{ key: "none", kind: "text", label: emptyTools }]
      : [
          ...tools.items.map((tool) => ({
            key: tool.name,
            kind: "text" as const,
            label: `${tool.name} · ${tool.readOnly ? "Reads" : "Writes"}`,
            ...(tool.description ? { detail: tool.description } : {}),
          })),
          ...sectionRows("tools", tools, `Show all ${data.toolCount} tools`),
        ],
  });
  if (data.skills?.length)
    sections.push({
      key: "skills",
      title: "Skills",
      rows: [
        ...skills.items.map((skill) => ({
          key: skill.name,
          kind: "text" as const,
          label: skill.name,
          ...(skill.description ? { detail: skill.description } : {}),
        })),
        ...sectionRows("skills", skills, `Show all ${data.skillCount} skills`),
      ],
    });
  if (scheduleSection) sections.push(scheduleSection);
  if (data.workflows?.length || workflowRuns.visible.length || workflowRuns.error)
    sections.push({
      key: "workflows",
      title: "Workflows",
      rows: [
        ...(data.workflows ?? []).map((workflow) => ({
          key: workflow.name,
          kind: "button" as const,
          label: `Start ${workflow.name}`,
          ...(workflow.description ? { detail: workflow.description } : {}),
          opens: true,
          onPress: () => setStarting(workflow),
        })),
        ...workflowRuns.visible.map((run): NativeSettingsRow => {
          const live = pluginWorkflowRunLive(run);
          const stop = () =>
            action.run(`stop:${run.id}`, () =>
              stopPluginWorkflow(host, plugin.id, run.id).then(workflowRuns.retry),
            );
          return {
            key: run.id,
            kind: "button",
            label: run.workflow,
            detail: [
              action.pending === `stop:${run.id}` ? "Stopping…" : pluginWorkflowRunLabel(run),
              when(run.createdAt),
              live && action.pending !== `stop:${run.id}` ? "Tap to stop" : null,
            ]
              .filter(Boolean)
              .join(" · "),
            disabled: !live || action.pending !== null,
            // A tap on a live run stops it after asking; the swipe action stops it at once.
            onPress: () =>
              confirmDestructive({
                title: `Stop ${run.workflow}?`,
                message: "It stops where it is. Steps it already finished stay done.",
                confirm: "Stop",
                onConfirm: stop,
              }),
            ...(live ? { actions: [{ label: "Stop", destructive: true, onPress: stop }] } : {}),
          };
        }),
        ...(workflowRuns.loaded && workflowRuns.more
          ? [
              {
                key: "runs:more",
                kind: "button" as const,
                label: workflowRuns.loadingMore ? "Loading…" : "Show more runs",
                disabled: workflowRuns.loadingMore,
                onPress: workflowRuns.showMore,
              },
            ]
          : []),
        ...runReadRows(
          "workflow-runs",
          workflowRuns.error,
          workflowRuns.loaded,
          workflowRuns.retry,
        ),
      ],
      ...(data.workflows === null
        ? {
            footer: {
              text:
                plugin.status === "ready"
                  ? "This version's workflows couldn't be read, so none can be started. Runs already under way are listed."
                  : "Workflows can be started once its accounts are connected and a version builds. Runs already under way are listed.",
            },
          }
        : {}),
    });
  if (data.webhooks.length)
    sections.push({
      key: "webhooks",
      title: "Webhooks",
      rows: data.webhooks.map((entry) => ({
        key: entry.id,
        kind: "button",
        label:
          entry.status === "setup-required"
            ? `Finish setting up ${entry.name}`
            : entry.status === "stopping" || entry.status === "disabled"
              ? `Finish removing ${entry.name}`
              : entry.name,
        detail: pluginWebhookStatusText(entry),
        opens: true,
        onPress: () => setWebhook(entry.id),
      })),
      ...(data.webhookUnavailable ? { footer: { text: data.webhookUnavailable } } : {}),
    });
  if (data.versions.length)
    sections.push({
      key: "versions",
      title: "Versions",
      rows: [
        ...versions.items.map((version): NativeSettingsRow => ({
          key: version.id,
          kind: "button" as const,
          label: version.createdAt
            ? `Version ${version.version} · ${when(version.createdAt)}`
            : `Version ${version.version}`,
          detail: version.active
            ? `In use · ${pluginAuthorText(version.author)}`
            : pluginAuthorText(version.author),
          disabled: version.active || action.pending !== null,
          onPress: () =>
            Alert.alert(
              "Use this version?",
              `${plugin.name} will run this version's code from now on. Anything it has stored stays as it is: switching back changes code, not data.`,
              [
                { style: "cancel", text: "Cancel" },
                {
                  text: "Use this version",
                  onPress: () =>
                    action.run("activate", () =>
                      host.dispatch({
                        type: "plugins.version.activate",
                        pluginId: plugin.id,
                        version: version.version,
                        idempotencyKey: mutationIdempotencyKey("plugins.version.activate"),
                      }),
                    ),
                },
              ],
            ),
        })),
        ...sectionRows("versions", versions, `Show all ${data.versionCount} versions`),
      ],
      footer: { text: "Switching versions changes the plugin's code, not the data it has stored." },
    });
  sections.push({
    key: "remove",
    title: "",
    rows: [
      {
        key: "remove",
        kind: "button",
        label: `Remove ${plugin.name}`,
        destructive: true,
        disabled: action.pending !== null,
        onPress: () =>
          confirmDestructive({
            title: `Remove ${plugin.name}?`,
            message: "Its code, versions, schedules and stored data go with it.",
            confirm: "Remove",
            onConfirm: () =>
              action.run("remove", async () => {
                await removePlugin(host, plugin.id);
                navigation.goBack();
              }),
          }),
      },
    ],
    footer: {
      text: "Agents lose its tools. Connected accounts stay saved; remove them in Plugins → Connected accounts.",
    },
  });
  return (
    <>
      <NativeSettingsPage sections={sections} />
      {server.sheet}
      {sharing.sheet}
      {editing ? (
        <EditPluginAccount
          host={host}
          account={editing}
          onClose={() => setEditing(null)}
          onSaved={retry}
        />
      ) : null}
      {naming ? (
        <RenamePlugin
          host={host}
          name={plugin.name}
          onClose={() => setNaming(false)}
          pluginId={plugin.id}
        />
      ) : null}
      {starting ? (
        <StartWorkflow
          host={host}
          onClose={() => setStarting(null)}
          onStarted={() => {
            setStarting(null);
            workflowRuns.retry();
          }}
          pluginId={plugin.id}
          workflow={starting}
        />
      ) : null}
      {pageOpen && data.page && !data.page.unavailable ? (
        <Sheet open title={plugin.name} onClose={() => setPageOpen(false)}>
          {/* A link's tab opens on the screen under this sheet, so the sheet gives way first. */}
          <ConversationLinksProvider
            deploymentId={deploymentId}
            hostClient={host}
            onOpen={closePage}
          >
            <AppFrame client={host} pluginId={data.page.reference.pluginId} />
          </ConversationLinksProvider>
        </Sheet>
      ) : null}
      {webhook ? (
        <WebhookSetup
          host={host}
          onClose={() => {
            setWebhook(null);
            retry();
          }}
          pluginId={plugin.id}
          webhookId={webhook}
        />
      ) : null}
    </>
  );
}

function RenamePlugin(props: {
  host: HostClient;
  name: string;
  onClose: () => void;
  pluginId: string;
}) {
  const [name, setName] = useState(props.name);
  const action = usePluginAction(props.host, `rename:${props.pluginId}`, "rename it", "renamed");
  const trimmed = name.trim();
  const save = () =>
    trimmed === props.name
      ? props.onClose()
      : action.run("rename", async () => {
          await props.host.dispatch({
            type: "plugins.rename",
            pluginId: props.pluginId,
            name: trimmed,
            idempotencyKey: mutationIdempotencyKey("plugins.rename"),
          });
          props.onClose();
        });
  return (
    <NativeSettingsPage
      sheet={{ title: "Rename", onClose: props.onClose }}
      sections={[
        {
          key: "name",
          title: "",
          rows: [
            {
              key: "name",
              kind: "input",
              label: "Name",
              value: name,
              onChange: setName,
              onSubmit: save,
            },
            {
              key: "save",
              kind: "primary",
              label: action.pending ? "Saving…" : "Save",
              disabled: trimmed === "" || trimmed.length > 160 || action.pending !== null,
              onPress: save,
            },
          ],
          ...(action.footer ? { footer: action.footer } : {}),
        },
      ]}
    />
  );
}

function StartWorkflow(props: {
  host: HostClient;
  onClose: () => void;
  onStarted: () => void;
  pluginId: string;
  workflow: Workflow;
}) {
  const form = pluginInputForm(props.workflow.inputSchema);
  const [answers, setAnswers] = useState<PluginFormAnswers>({});
  const action = usePluginAction(
    props.host,
    `workflow:${props.pluginId}:${props.workflow.name}`,
    "start this workflow",
    "started",
  );
  const content = pluginInputContent(form, answers);
  return (
    <NativeSettingsPage
      sheet={{ title: `Start ${props.workflow.name}`, onClose: props.onClose }}
      sections={[
        {
          key: "input",
          title: props.workflow.description ?? "",
          rows: pluginFormRows(form, answers, setAnswers),
          ...(action.error
            ? { footer: { text: action.error, tone: "danger" as const } }
            : "problem" in content && form.unsupported.length
              ? { footer: { text: content.problem } }
              : {}),
        },
        {
          key: "start",
          title: "",
          rows: [
            {
              key: "start",
              kind: "primary",
              label: action.pending ? "Starting…" : "Start",
              disabled: "problem" in content || action.pending !== null,
              onPress: () =>
                "content" in content &&
                action.run("start", () =>
                  startPluginWorkflow(
                    props.host,
                    props.pluginId,
                    props.workflow.name,
                    content.content,
                  ).then(props.onStarted),
                ),
            },
          ],
        },
      ]}
    />
  );
}

/** "Show all" for a section the detail sends the first few of, with the Host's further pages. */
function sectionRows(
  key: string,
  section: ReturnType<typeof usePluginSection<unknown>>,
  label: string,
): NativeSettingsRow[] {
  if (!section.expandable) return [];
  const more = section.more;
  return [
    ...(section.error
      ? [
          {
            key: `${key}:failed`,
            kind: "status" as const,
            tone: "bad" as const,
            label: `Couldn't read all of its ${key}.`,
            detail: presentClientIssue({ ...section.error, resource: key }).title,
          },
          {
            key: `${key}:retry`,
            kind: "button" as const,
            label: "Try again",
            onPress: section.retry,
          },
        ]
      : []),
    ...(more
      ? [
          {
            key: `${key}:more`,
            kind: "button" as const,
            label: section.loadingMore ? "Loading…" : `Show more ${key}`,
            disabled: section.loadingMore,
            onPress: more,
          },
        ]
      : []),
    {
      key: `${key}:all`,
      kind: "button",
      label: section.loading ? "Loading…" : section.all ? "Show fewer" : label,
      disabled: section.loading,
      onPress: section.toggle,
    },
  ];
}

/** A run read's state as rows: loading, or a failure with a retry, never an empty list. */
function runReadRows(
  key: string,
  error: ClientIssue | null,
  loaded: boolean,
  retry: () => void,
): NativeSettingsRow[] {
  if (error)
    return [
      {
        key: `${key}:failed`,
        kind: "status",
        tone: "bad",
        label: presentClientIssue({ ...error, resource: "these runs" }).title,
      },
      { key: `${key}:retry`, kind: "button", label: "Try again", onPress: retry },
    ];
  return loaded ? [] : [{ key: `${key}:loading`, kind: "text", label: "Loading runs…" }];
}

function WebhookSetup(props: {
  host: HostClient;
  onClose: () => void;
  pluginId: string;
  webhookId: string;
}) {
  const setup = usePluginRead(
    props.host,
    () => readPluginWebhookSetup(props.host, props.pluginId, props.webhookId),
    `webhook-setup:${props.webhookId}`,
    "webhook setup",
    { pluginId: props.pluginId, categories: ["webhooks", "webhookSources"] },
  );
  const action = usePluginAction(props.host, `webhook:${props.pluginId}:${props.webhookId}`);
  const [answers, setAnswers] = useState<PluginFormAnswers>({});
  const [secret, setSecret] = useState("");
  const [copied, setCopied] = useState<string | null>(null);
  const data = setup.data;
  const copy = (key: string, value: string) =>
    void Clipboard.setStringAsync(value).then(
      () => setCopied(key),
      () => action.setError("Copy was blocked. Select the text to copy it."),
    );
  const remove = () =>
    confirmDestructive({
      title: "Remove this webhook?",
      message:
        "Events stop reaching this plugin. If the service already has this address, you'll be asked to remove it there too.",
      confirm: "Remove",
      onConfirm: () =>
        action.run("remove", () =>
          removePluginWebhook(props.host, props.pluginId, props.webhookId).then(async () => {
            const next = await readPluginWebhookSetup(
              props.host,
              props.pluginId,
              props.webhookId,
            ).catch(() => null);
            if (next?.step === "remove") await setup.reload();
            else props.onClose();
          }),
        ),
    });
  if (!data)
    return (
      <NativeSettingsPage
        sheet={{ title: "Webhook", onClose: props.onClose }}
        sections={[
          {
            key: "loading",
            title: "",
            rows: [{ key: "loading", kind: "text", label: setup.error ?? "Loading setup…" }],
          },
        ]}
      />
    );
  const form = pluginWebhookSetupForm(data);
  const completion = pluginWebhookSetupCompletion(props.pluginId, data, answers, secret);
  const sections: NativeSettingsSection[] = [
    {
      key: "setup",
      title: "",
      rows: [
        ...(data.unavailable
          ? [
              {
                key: "unavailable",
                kind: "status" as const,
                tone: "attention" as const,
                label: data.unavailable,
              },
            ]
          : []),
        ...(data.step === "done"
          ? [
              {
                key: "done",
                kind: "status" as const,
                tone: "good" as const,
                label: `This webhook is set up. ${pluginWebhookStatusText(data.webhook)}.`,
              },
            ]
          : []),
        ...(data.instructions
          ? [{ key: "how", kind: "text" as const, label: data.instructions }]
          : []),
        ...(data.step !== "done"
          ? [
              {
                key: "url",
                kind: "button" as const,
                label: copied === "url" ? "Address copied" : "Copy the address to give the service",
                ...addressDetail(data.callbackUrl),
                onPress: () => copy("url", data.callbackUrl),
              },
            ]
          : []),
        ...(form.secret?.kind === "generated"
          ? [
              {
                key: "secret",
                kind: "button" as const,
                label:
                  copied === "secret"
                    ? "Secret copied"
                    : "Copy the signing secret to give the service",
                detail: form.secret.value,
                onPress: () => copy("secret", (form.secret as { value: string }).value),
              },
            ]
          : []),
      ],
      ...(form.secret?.kind === "generated" && data.step === "configure"
        ? { footer: { text: "The secret is shown only until setup is done." } }
        : {}),
    },
  ];
  if (data.step === "configure") {
    const rows: NativeSettingsRow[] = [
      ...(form.secret?.kind === "provider"
        ? [
            {
              key: "provider-secret",
              kind: "input" as const,
              label: "Signing secret from the service",
              secure: true,
              value: secret,
              onChange: setSecret,
            },
          ]
        : []),
      ...pluginFormRows(form.fields, answers, setAnswers),
    ];
    if (rows.length) sections.push({ key: "fields", title: "What the service gave you", rows });
  }
  sections.push({
    key: "actions",
    title: "",
    rows:
      data.step === "configure"
        ? [
            {
              key: "complete",
              kind: "primary",
              label: action.pending === "complete" ? "Finishing…" : "Done",
              disabled: "problem" in completion || action.pending !== null,
              onPress: () =>
                "command" in completion &&
                action.run("complete", () =>
                  completePluginWebhookSetup(props.host, completion.command).then(props.onClose),
                ),
            },
            {
              key: "remove",
              kind: "button",
              label: "Remove webhook",
              destructive: true,
              disabled: action.pending !== null,
              onPress: remove,
            },
          ]
        : data.step === "remove"
          ? [
              {
                key: "confirm",
                kind: "button",
                label: "I've removed it at the service",
                destructive: true,
                disabled: action.pending !== null,
                onPress: () =>
                  action.run("confirm", () =>
                    confirmPluginWebhookRemoval(props.host, props.pluginId, props.webhookId).then(
                      props.onClose,
                    ),
                  ),
              },
            ]
          : [
              {
                key: "remove",
                kind: "button",
                label: "Remove webhook",
                destructive: true,
                disabled: action.pending !== null,
                onPress: remove,
              },
            ],
    ...(action.error
      ? { footer: { text: action.error, tone: "danger" as const } }
      : data.step === "configure" && form.fields.unsupported.length && "problem" in completion
        ? { footer: { text: completion.problem } }
        : {}),
  });
  return (
    <NativeSettingsPage
      sheet={{
        title: data.step === "remove" ? "Remove the webhook" : `Set up ${data.webhook.name}`,
        onClose: props.onClose,
      }}
      sections={sections}
    />
  );
}
