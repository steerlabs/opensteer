import {
  accessCopy as words,
  devicePluginsView,
  pluginAccessRows,
  pluginAccessView,
  type AccessDeviceView,
  type AccessPluginView,
  type AccessView,
  type PluginSource,
} from "@opensteer/client/access";
import { accessTargetKey, type AgentConnection } from "@opensteer/protocol";
import {
  accessLink,
  choices,
  detail,
  note,
  toolSections,
  type AccessEditor,
  type OpenAccess,
} from "./access-settings.js";
import type {
  NativeSettingsRow as Row,
  NativeSettingsSection as Section,
} from "./native-settings-page.types.js";

/** Every plugin, wherever it is used. */
export function pluginListSection(view: AccessView, open: OpenAccess): Section {
  const plugins = pluginAccessRows(view);
  return {
    key: "plugins-access",
    title: "",
    rows: plugins.length
      ? plugins.map((item) => ({
          key: item.plugin.pluginId,
          kind: "button",
          label: item.title,
          mark: { definitionId: item.plugin.pluginId, name: item.title },
          detail: detail(item.summary, item.detail),
          opens: true,
          onPress: () => open(item.destination),
        }))
      : [{ key: "empty", kind: "text", label: words.noPlugins }],
  };
}

/** The plugins on one device, each with its choice beside it. */
export function devicePluginSections(
  { view, disabled, save }: AccessEditor,
  device: AccessDeviceView,
  open: OpenAccess,
  query = "",
  options: Parameters<typeof devicePluginsView>[3] = {},
): Section[] {
  const page = devicePluginsView(view, device, query, options);
  return [
    note("about", page.note ?? page.lead),
    ...page.groups.map((group): Section => ({
      key: group.key,
      title: group.title,
      rows: group.rows.map((row): Row => {
        const { pluginId } = row.plugin;
        const mark = { definitionId: pluginId, name: row.title };
        const onOpen = () => open(row.destination);
        return row.choices.length
          ? {
              key: pluginId,
              kind: "chips",
              label: row.title,
              value: row.decision,
              choices: row.choices,
              disabled,
              onChange: (value) => {
                const choice = row.choices.find((c) => c.value === value);
                if (choice && value !== row.decision) save(choice.change);
              },
              thing: { mark, detail: row.detail, quiet: row.decision === "allow", onOpen },
            }
          : {
              key: pluginId,
              kind: "button",
              label: row.title,
              detail: row.summary,
              mark,
              opens: true,
              onPress: onOpen,
            };
      }),
    })),
    ...((page.empty
      ? [{ key: "empty", title: "", rows: [{ key: "empty", kind: "text", label: page.empty }] }]
      : []) satisfies Section[]),
  ];
}

export function pluginSections(
  editor: AccessEditor,
  plugin: AccessPluginView,
  open: OpenAccess,
  options: {
    expanded: string | null | undefined;
    expand: (key: string | null) => void;
    source?: PluginSource | undefined;
    connections?: readonly AgentConnection[] | undefined;
    setupDeviceId?: string;
    localRows?: (deviceId: string) => Row[];
    here?: string | null;
    permissionsOf?: NonNullable<Parameters<typeof pluginAccessView>[2]>["permissionsOf"];
  },
): Section[] {
  const { view, disabled, save } = editor;
  const page = pluginAccessView(view, plugin, {
    ...(options.connections ? { connections: options.connections } : {}),
    ...(options.setupDeviceId ? { setupDeviceId: options.setupDeviceId } : {}),
    ...(options.permissionsOf ? { permissionsOf: options.permissionsOf } : {}),
    here: options.here ?? null,
  });
  const initial = options.source
    ? accessTargetKey({ kind: "plugin", pluginId: plugin.pluginId, source: options.source })
    : null;
  const expanded =
    options.expanded === undefined
      ? (page.sources.find((s) => s.key === initial) ?? page.sources[0])?.key
      : options.expanded;
  const sections: Section[] = [];
  for (const [index, source] of page.sources.entries()) {
    const shown = expanded === source.key;
    const rows: Row[] = [
      {
        key: "source",
        kind: "button",
        label: source.title,
        detail: detail(source.summary, source.detail),
        onPress: () => options.expand(shown ? null : source.key),
        expanded: shown,
      },
    ];
    if (shown) {
      if (source.link) rows.push(accessLink(source.link, open));
      rows.push(
        ...choices(source.choices, source.decision, disabled, (choice) => save(choice.change)),
      );
      const needs = source.needs;
      if (needs)
        rows.push({
          key: "needs",
          kind: "status",
          tone: "attention",
          label: needs.title,
          ...(needs.detail ? { detail: needs.detail } : {}),
        });
      if (source.target.source.kind === "device" && source.decision === "allow" && !source.needs)
        rows.push(...(options.localRows?.(source.target.source.deviceId) ?? []));
    }
    sections.push({
      key: source.key,
      title: index === 0 ? (page.heading ?? words.deviceHeading) : "",
      rows,
      ...(shown && source.note ? { footer: { text: source.note } } : {}),
    });
    if (shown && source.picker)
      sections.push(
        ...toolSections(source.key, source.picker, disabled, (scope) =>
          save(source.changeTools(scope)),
        ),
      );
  }
  if (!page.sources.length)
    sections.push({
      key: "empty",
      title: "",
      rows: [{ key: "empty", kind: "text", label: "No sources available" }],
    });
  if (page.who.length)
    sections.push({
      key: "who",
      title: words.who,
      rows: page.who.map(({ title, summary, destination }): Row =>
        destination
          ? {
              key: destination.connectionId,
              kind: "button",
              label: title,
              detail: summary,
              opens: true,
              onPress: () => open(destination),
            }
          : { key: "tasks", kind: "text", label: title, detail: summary },
      ),
    });
  return sections;
}
