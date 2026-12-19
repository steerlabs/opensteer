import {
  accessCopy as words,
  accessRead,
  previewAccessChange,
  saveAccess,
  type AccessChange,
  type AccessDestination,
  type AccessView,
  type ToolScope,
  type toolPickerView,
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
      case "agent": {
        const { connectionId, pluginId } = destination;
        return navigation.navigate("ConnectedAgent", {
          deploymentId,
          connectionId,
          ...(pluginId ? { pluginId } : {}),
        });
      }
      case "plugin":
        return navigation.navigate("PluginDetail", {
          deploymentId,
          pluginId: destination.pluginId,
          source: destination.source,
        });
      case "plugins":
        return navigation.navigate("SettingsDevicePlugins", {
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

export function useAccessRead(host: HostClient | null, enabled = true) {
  const available = !!host?.accessRulesAvailable?.();
  const read = useClientRead(host && available && enabled ? accessRead(host) : null);
  const footer = settingsFooter(readLine(read, read.refresh));
  const status: Section[] =
    !available || !enabled
      ? []
      : footer
        ? [{ key: "access-read", title: "", rows: [], footer }]
        : !read.data
          ? [loadingAccess()]
          : [];
  return { available, view: read.data, status, failed: !!read.issue, refresh: read.refresh };
}

export interface AccessEditor {
  view: AccessView;
  disabled: boolean;
  save: (change: AccessChange, onSaved?: () => void) => void;
}

/** Preview only the revision that was tapped. A new read (including a conflict)
 * always wins. The Host handles presence through the same dispatch as other settings. */
export function useAccessSettings(host: HostClient, key: string) {
  const read = useAccessRead(host);
  const saving = useRef(false);
  const [pending, setPending] = useState<{ view: AccessView; change: AccessChange } | null>(null);
  const action = useScreenAction(host, "access:" + key, {
    label: "save access settings",
    done: "saved",
    execute: ({ view, change }: { view: AccessView; change: AccessChange }) =>
      saveAccess(host, view, change),
  });
  const { view, status } = read;
  const result = action.state.outcome;
  if (result?.kind === "confirmed" && result.value.message)
    status.push(note("conflict", result.value.message, true));
  const footer = settingsFooter(action.line);
  if (footer) status.push({ key: "access-save", title: "", rows: [], footer });
  const disabled = read.failed || action.running || !!pending;
  const editor: AccessEditor | null = !view
    ? null
    : {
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
              if (outcome.kind === "unconfirmed") read.refresh();
            })
            .finally(() => {
              saving.current = false;
              setPending(null);
            });
        },
      };
  return { ...read, editor };
}

export function choices<T extends { value: string; label: string; note?: string }>(
  options: readonly T[],
  value: string,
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

export function toolSections(
  key: string,
  picker: ReturnType<typeof toolPickerView>,
  disabled: boolean,
  change: (scope: ToolScope) => void,
): Section[] {
  return [
    {
      key: key + ":tools",
      title: picker.choices.length ? picker.title : "",
      rows: [
        ...choices(picker.choices, picker.scope.kind, disabled, (option) => change(option.scope)),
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
      ],
      footer: { text: [picker.note, picker.limit].filter(Boolean).join(" ") },
    },
  ];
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
