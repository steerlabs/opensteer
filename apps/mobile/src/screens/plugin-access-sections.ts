import {
  accessCopy as words,
  pluginAccessRows,
  pluginAccessView,
  type AccessPluginView,
  type AccessView,
  type PluginSource,
} from "@opensteer/client/access";
import { accessTargetKey, type AgentConnection } from "@opensteer/protocol";
import {
  accessLink,
  choices,
  detail,
  toolSections,
  type AccessEditor,
  type OpenAccess,
} from "./access-settings.js";
import type {
  NativeSettingsRow as Row,
  NativeSettingsSection as Section,
} from "./native-settings-page.types.js";

export function pluginListSection(view: AccessView, open: OpenAccess, deviceId?: string): Section {
  const plugins = pluginAccessRows(view, deviceId);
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
      : [{ key: "empty", kind: "text", label: "No plugins yet" }],
  };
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
  },
): Section[] {
  const { view, disabled, save } = editor;
  const page = pluginAccessView(view, plugin, {
    ...(options.connections ? { connections: options.connections } : {}),
    ...(options.setupDeviceId ? { setupDeviceId: options.setupDeviceId } : {}),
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
      if (
        source.target.source.kind === "device" &&
        source.decision === "allow" &&
        (!source.needs || source.needsPermission)
      )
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
