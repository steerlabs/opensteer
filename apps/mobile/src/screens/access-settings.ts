import {
  accessCopy as words,
  accessRead,
  picksNothing,
  previewAccessChange,
  saveAccess,
  type AccessChange,
  type AccessDestination,
  type AccessView,
  type ToolScope,
  type ToolPickerView,
} from "@opensteer/client/access";
import type { HostClient } from "@opensteer/client/host";
import { useClientRead } from "@opensteer/client/react";
import { useNavigation } from "@react-navigation/native";
import { useRef, useState } from "react";
import { readLine, settingsFooter, useScreenAction } from "../ui/client-feedback.js";
import type {
  NativeSettingsRow as Row,
  NativeSettingsSection as Section,
} from "./native-settings-page.types.js";

export type OpenAccess = (destination: AccessDestination) => void;
export function useOpenAccess(deploymentId: string): OpenAccess {
  const navigation = useNavigation();
  return (destination) => {
    switch (destination.page) {
      case "device":
        return navigation.navigate("SettingsDeviceDetail", {
          deploymentId,
          machineId: destination.deviceId,
        });
      case "agents":
        return navigation.navigate("SettingsExternalAgents", { deploymentId });
      case "plugin":
        return navigation.navigate("PluginDetail", {
          deploymentId,
          pluginId: destination.pluginId,
        });
      case "plugins":
        return navigation.navigate("SettingsPlugins", {
          deploymentId,
          deviceId: destination.deviceId,
        });
      default:
        return navigation.navigate("SettingsAccess", {
          deploymentId,
          destination: { ...destination, page: destination.page },
        });
    }
  };
}

export function note(key: string, text: string, danger = false): Section {
  return { key, title: "", rows: [], footer: { text, ...(danger ? { tone: "danger" } : {}) } };
}
/** A note inside a card, about the rows beside it. */
export const aside = (key: string, label: string): Row => ({
  key,
  kind: "text",
  role: "note",
  label,
});
export function loadingAccess(): Section {
  return {
    key: "access-loading",
    title: "",
    rows: [0, 1, 2].map((i) => ({
      key: String(i),
      kind: "placeholder",
      label: "Loading access settings",
    })),
  };
}
export const detail = (...parts: (string | null | undefined)[]) =>
  parts.filter(Boolean).join(" · ");

export function useAccessRead(host: HostClient | null) {
  const read = useClientRead(host ? accessRead(host) : null);
  const footer = settingsFooter(readLine(read, read.refresh));
  const status: Section[] = footer
    ? [{ key: "access-read", title: "", rows: [], footer }]
    : !read.data
      ? [loadingAccess()]
      : [];
  return { view: read.data, status, failed: !!read.issue, refresh: read.refresh };
}

export interface AccessEditor {
  view: AccessView;
  disabled: boolean;
  save: (change: AccessChange, onSaved?: () => void) => void;
}

/**
 * Saves one change at a time against the view the person saw, showing it at once. A new read,
 * including the one a conflict brings, always wins.
 */
export function useAccessSave(
  host: HostClient,
  key: string,
  read: {
    readonly view: AccessView | null;
    readonly failed: boolean;
    readonly refresh: () => void;
  },
): { readonly editor: AccessEditor | null; readonly status: readonly Section[] } {
  const { view, failed, refresh } = read;
  const saving = useRef(false);
  const [pending, setPending] = useState<{ view: AccessView; change: AccessChange } | null>(null);
  const action = useScreenAction(host, "access:" + key, {
    label: "save access settings",
    done: "saved",
    execute: ({ view, change }: { view: AccessView; change: AccessChange }) =>
      saveAccess(host, view, change),
  });
  const status: Section[] = [];
  const result = action.state.outcome;
  if (result?.kind === "confirmed" && result.value.message)
    status.push(note("conflict", result.value.message, true));
  const footer = settingsFooter(action.line);
  if (footer) status.push({ key: "access-save", title: "", rows: [], footer });
  const disabled = failed || action.running || !!pending;
  if (!view) return { editor: null, status };
  return {
    status,
    editor: {
      view: pending?.view === view ? previewAccessChange(view, pending.change) : view,
      disabled,
      save(change, onSaved) {
        if (disabled || saving.current) return;
        saving.current = true;
        setPending({ view, change });
        void action
          .run({ view, change })
          .then((outcome) => {
            if (outcome.kind === "confirmed" && outcome.value.outcome === "saved") onSaved?.();
          })
          .finally(() => {
            refresh();
            saving.current = false;
            setPending(null);
          });
      },
    },
  };
}

/** Every rule the Home holds, and saving one. */
export function useAccessSettings(host: HostClient, key: string) {
  const read = useAccessRead(host);
  const { editor, status } = useAccessSave(host, key, read);
  return { ...read, editor, status: [...read.status, ...status] };
}

export function choices<T extends { value: string; label: string; note?: string }>(
  options: readonly T[],
  value: string | null,
  disabled: boolean,
  pick: (choice: T) => void,
): Row[] {
  return options.map((option) => ({
    key: option.value,
    kind: "choice",
    label: option.label,
    ...(option.note ? { detail: option.note } : {}),
    selected: option.value === value,
    disabled,
    onPress: () => {
      if (value !== option.value) pick(option);
    },
  }));
}

/**
 * The tool list on a screen that has nothing picked. No tools at all is not a rule to save: it is
 * shown so until one is picked. What an agent is given has no such list (`cleared`).
 */
export interface ClearedTools {
  readonly key: string | null;
  readonly set: (key: string | null) => void;
}
export function useClearedTools(): ClearedTools {
  const [key, set] = useState<string | null>(null);
  return { key, set };
}

/** Which tools agents may use of one thing, under its own row: `name` says of what, read aloud. */
export function toolRows(
  { key, name }: { readonly key: string; readonly name: string },
  saved: ToolPickerView,
  disabled: boolean,
  save: (scope: ToolScope) => void,
  cleared: ClearedTools,
): Row[] {
  const picker = cleared.key === key && saved.cleared ? saved.cleared() : saved;
  const empty = picker.scope !== null && picksNothing(picker.scope);
  const change = (scope: ToolScope) => {
    const nothing = saved.cleared !== null && picksNothing(scope);
    cleared.set(nothing ? key : null);
    if (!nothing) save(scope);
  };
  return [
    ...choices(picker.choices, picker.scope?.kind ?? null, disabled, (option) =>
      change(option.scope),
    ).map((row) => ({ ...row, spoken: `${row.label}, ${name}` })),
    ...(picker.limit ? [aside("limit", picker.limit)] : []),
    ...(empty ? [aside("empty", picker.note)] : []),
    ...(picker.every
      ? [
          {
            key: "every",
            kind: "button" as const,
            label: picker.every.label,
            disabled,
            onPress: () => change(picker.every!.scope),
          },
        ]
      : []),
    ...picker.rows.map((tool): Row => ({
      key: "tool:" + tool.name,
      kind: "choice",
      label: tool.title || tool.name,
      detail: tool.detail,
      multiple: true,
      selected: tool.checked,
      disabled: disabled || tool.disabled,
      onPress: () => change(tool.toggle),
    })),
  ].map((row) => ({ ...row, key: `${key}:${row.key}` }));
}

export function accessLink(
  link: { label: string; destination: AccessDestination },
  open: OpenAccess,
): Row {
  return {
    key: "open:" + link.label,
    kind: "button",
    label: link.label,
    opens: true,
    onPress: () => open(link.destination),
  };
}

export function missingAccess(): Section {
  return {
    key: "missing-access",
    title: "",
    rows: [{ key: "missing", kind: "text", label: words.missing }],
  };
}
