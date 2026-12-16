import {
  accessCopy as words,
  agentAccessView,
  readAgentAccessOptions,
  type AgentGrantDraft,
} from "@opensteer/client/access";
import {
  agentBrowserOptions,
  agentHomeName,
  agentWords,
  agentSentence,
  phoneSentence,
  draftSharedProfiles,
  type HostClient,
  type SentencePart,
} from "@opensteer/client/host";
import type { ThreadAccessMode } from "@opensteer/core";
import { useState } from "react";
import { readLine, settingsFooter, useScreenRead } from "../ui/client-feedback.js";
import {
  accessLink,
  choices,
  detail,
  loadingAccess,
  note,
  toolSections,
  useAccessRead,
  type OpenAccess,
} from "./access-settings.js";
import type {
  NativeSettingsRow as Row,
  NativeSettingsSection as Section,
} from "./native-settings-page.types.js";

type Model = ReturnType<typeof agentAccessView>;
type Toggle = Model["devices"][number]["rows"][number];

export function useAgentEditor(host: HostClient | null, enabled: boolean, pluginId?: string) {
  const access = useAccessRead(host, enabled);
  const [expanded, expand] = useState<string | null>(pluginId ? "plugin:" + pluginId : null);
  const options = useScreenRead(host, {
    key: "agent-access-options",
    label: "apps and browser profiles",
    read:
      host && enabled && access.available ? (signal) => readAgentAccessOptions(host, signal) : null,
    subscribeInvalidation: (invalidate) => {
      if (!host) return () => {};
      const stop = host.subscribeConnectionsChanged(invalidate);
      const machines = host.watchPersonalResource("machine", invalidate);
      return () => {
        stop();
        machines();
      };
    },
  });
  if (!host || !enabled || !access.available) return null;
  const footer = settingsFooter(readLine(options, options.refresh));
  const status = [...access.status];
  if (footer) status.push({ key: "options", title: "", rows: [], footer });
  else if (!options.data && access.view) status.push(loadingAccess());
  const ready = !!access.view && !!options.data && !access.failed && !options.issue;
  const snapshot = host.getSnapshot();
  const browser = agentBrowserOptions(snapshot);
  function sections(input: {
    draft: AgentGrantDraft;
    mode: ThreadAccessMode;
    disabled: boolean;
    onChange: (draft: AgentGrantDraft) => void;
    onMode: (mode: ThreadAccessMode) => void;
    agent: SentencePart;
    open?: OpenAccess;
    createProfile?: boolean;
  }): Section[] {
    if (!access.view || !options.data) return status;
    const { draft, mode, onChange, onMode, agent, open } = input;
    const disabled = input.disabled || !ready;
    const model = agentAccessView(access.view, draft, mode, options.data);
    function toggle(row: Toggle): Row {
      return {
        kind: "toggle",
        key: row.key,
        label: row.title,
        value: row.on,
        disabled: disabled || row.disabled,
        ...(row.detail ? { detail: row.detail } : {}),
        onChange: (on) => onChange(row.set(on)),
      };
    }
    const fold = (key: string, label: string, summary: string): Row => ({
      key,
      kind: "button",
      label,
      detail: summary,
      expanded: expanded === key,
      onPress: () => expand(expanded === key ? null : key),
    });
    const result: Section[] = [
      ...status,
      {
        key: "scope",
        title: words.scopeHeading,
        rows: choices(model.choices, model.scope, disabled, (c) => onChange(c.draft)),
        ...(model.scope === "selected" ? { footer: { text: model.summary } } : {}),
      },
    ];
    if (model.scope === "selected") {
      model.devices.forEach((device, index) => {
        const key = "device:" + device.deviceId;
        const rows = [fold(key, device.title, device.summary)];
        if (expanded === key) {
          if (device.note) rows.push({ kind: "text", key: "note", label: device.note });
          if (open && device.link) rows.push(accessLink(device.link, open));
          for (const row of device.rows) {
            rows.push(toggle(row));
            if (open && row.link) rows.push(accessLink(row.link, open));
          }
          const machine = snapshot.machines.find((m) => m.id === device.deviceId);
          const runner = machine?.selfRunnerId ?? machine?.id;
          if (
            input.createProfile &&
            runner &&
            (browser.homes === null
              ? machine?.kind === "home"
              : browser.homes.some((h) => h.runnerId === runner))
          ) {
            const homeRunnerId = browser.homes === null ? null : runner;
            rows.push({
              kind: "toggle",
              key: "new",
              label: agentWords("consent.browser.newProfile"),
              detail: agentWords("consent.browser.newProfile.detail"),
              value: draft.newProfile?.homeRunnerId === homeRunnerId,
              disabled,
              onChange: (on) => onChange({ ...draft, newProfile: on ? { homeRunnerId } : null }),
            });
          }
        }
        result.push({ key, title: index === 0 ? words.devices : "", rows });
      });
      if (model.profiles.length)
        result.push({ key: "profiles", title: words.profiles, rows: model.profiles.map(toggle) });
      const shared = draftSharedProfiles(draft, { profiles: snapshot.browserProfiles });
      if (shared.length)
        result.push(
          note(
            "shared",
            phoneSentence(
              agentSentence(
                "consent.browser.shareWarning",
                { agent },
                { profile: shared.join(", ") },
              ),
            ),
          ),
        );
      model.plugins.forEach((plugin, index) => {
        const key = "plugin:" + plugin.pluginId;
        const rows = [fold(key, plugin.title, detail(plugin.summary, plugin.detail))];
        result.push({ key, title: index === 0 ? words.plugins : "", rows });
        if (expanded !== key) return;
        if (plugin.note) rows.push({ key: "note", kind: "text", label: plugin.note });
        if (open && plugin.link) rows.push(accessLink(plugin.link, open));
        rows.push({
          key: "use",
          kind: "toggle",
          label: plugin.label,
          value: plugin.on,
          disabled: disabled || plugin.disabled,
          onChange: (on) => onChange(plugin.set(on)),
        });
        if (!plugin.on) return;
        plugin.sources.forEach((source, i) => {
          const sourceKey = key + ":" + i;
          const row: Row = {
            key: sourceKey,
            kind: "choice",
            label: source.title,
            detail: source.summary,
            selected: source.on,
            multiple: true,
            disabled: disabled || source.disabled,
            onPress: () => onChange(source.set(!source.on)),
          };
          if (plugin.sources.length > 1 || source.disabled) rows.push(row);
          if (open && source.link && !plugin.link)
            rows.push({ ...accessLink(source.link, open), key: sourceKey + ":open" });
          if (!plugin.picker && source.picker) {
            result.push(
              { key: sourceKey, title: source.title, rows: [] },
              ...toolSections(sourceKey, source.picker, disabled, (scope) =>
                onChange(source.setTools(scope)),
              ),
            );
          }
        });
        if (plugin.picker)
          result.push(
            ...toolSections(key, plugin.picker, disabled, (scope) =>
              onChange(plugin.setTools(scope)),
            ),
          );
      });
      if (model.other.length)
        result.push({ key: "other", title: words.savedChoices, rows: model.other.map(toggle) });
      const home = agentHomeName(snapshot);
      result.push({
        key: "tasks",
        title: "",
        rows: [
          {
            kind: "toggle",
            key: "tasks",
            label: agentWords("consent.tasks.title"),
            detail: `Lets it run tasks on ${home}, including reading and changing files and running commands.`,
            disabled,
            value: model.tasks.on,
            onChange: (on) => onChange(model.tasks.set(on)),
          },
        ],
        ...(model.tasks.on
          ? { footer: { text: agentWords("consent.tasks.warning", { home }), tone: "danger" } }
          : {}),
      });
    }
    const legacy = !model.mode.choices.some((c) => c.value === mode);
    result.push({
      key: "mode",
      title: words.beforeChanges,
      rows: [
        ...(legacy ? [{ kind: "text" as const, key: "current", label: model.mode.label }] : []),
        ...choices(model.mode.choices, mode, disabled, (c) => onMode(c.value)),
      ],
      footer: { text: model.mode.note },
    });
    if (!model.valid)
      result.push(note("invalid", "This selection is too large. Choose fewer items.", true));
    return result;
  }
  return {
    sections,
    valid: (draft: AgentGrantDraft, mode: ThreadAccessMode) =>
      !!(
        ready &&
        access.view &&
        options.data &&
        agentAccessView(access.view, draft, mode, options.data).valid
      ),
  };
}
