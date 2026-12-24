import { pluginRulesView, type AccessPluginView } from "@opensteer/client/access";
import {
  accessLink,
  aside,
  choices,
  toolRows,
  type AccessEditor,
  type ClearedTools,
  type OpenAccess,
} from "./access-settings.js";
import type {
  NativeSettingsRow as Row,
  NativeSettingsSection as Section,
} from "./native-settings-page.types.js";

/**
 * What agents can do with a plugin, on its own page and nowhere else. One it works through in a
 * single way is chosen at once; on several computers or accounts each opens in place.
 */
export function pluginRuleSections(
  { disabled, save }: AccessEditor,
  plugin: AccessPluginView,
  open: OpenAccess,
  options: {
    readonly expanded: string | null;
    readonly expand: (key: string | null) => void;
    readonly cleared: ClearedTools;
  },
): Section[] {
  const rules = pluginRulesView(plugin);
  const { everyComputer, sources, who } = rules;
  if (!sources.length) return [];
  type Item = (typeof sources)[number] | NonNullable<typeof everyComputer>;
  /** What a choice is about, read aloud: the plugin, and where, when it has several places. */
  const about = (item: Item) =>
    sources.length > 1 ? `${plugin.name}, ${item.title}` : plugin.name;
  const source = (item: Item): Row[] => [
    ...choices(item.choices, item.decision, disabled, (choice) =>
      save(item.change(choice.value)),
    ).map((row) => ({
      ...row,
      key: `${item.key}:${row.key}`,
      spoken: `${row.label}, ${about(item)}`,
    })),
    ...(item.note ? [aside(`${item.key}:note`, item.note)] : []),
    ...(item.link ? [{ ...accessLink(item.link, open), key: `${item.key}:open` }] : []),
    ...(item.picker
      ? [
          {
            key: `${item.key}:tools`,
            kind: "text" as const,
            role: "heading" as const,
            label: item.picker.title,
            detail: item.picker.note,
          },
          ...toolRows(
            { key: item.key, name: about(item) },
            item.picker,
            disabled,
            (tools) => save(item.changeTools(tools)),
            options.cleared,
          ),
        ]
      : []),
    ...(item.limited && everyComputer
      ? [
          aside(`${item.key}:limited`, item.limited.note),
          {
            key: `${item.key}:every`,
            kind: "button" as const,
            label: item.limited.label,
            onPress: () => options.expand(everyComputer.key),
          },
        ]
      : []),
  ];
  return [
    {
      key: "rules",
      title: rules.title,
      rows:
        sources.length === 1 && !everyComputer
          ? source(sources[0]!)
          : [...(everyComputer ? [everyComputer] : []), ...sources].flatMap((item): Row[] => {
              const shown = options.expanded === item.key;
              return [
                {
                  key: item.key,
                  kind: "button",
                  label: item.title,
                  detail: item.summary,
                  expanded: shown,
                  onPress: () => options.expand(shown ? null : item.key),
                },
                ...(shown ? source(item) : []),
              ];
            }),
    },
    ...(who
      ? [
          {
            key: "who",
            title: "",
            rows: [
              {
                key: "who",
                kind: "button" as const,
                label: who.label,
                detail: who.note,
                opens: true,
                symbol: "agents" as const,
                onPress: () => open(who.destination),
              },
            ],
          },
        ]
      : []),
  ];
}
