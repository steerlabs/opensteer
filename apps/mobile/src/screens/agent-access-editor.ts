import {
  accessCopy as words,
  agentAccessOptions,
  agentAccessView,
  type AgentGrantDraft,
} from "@opensteer/client/access";
import {
  agentBrowserOptions,
  agentWords,
  agentSentence,
  phoneSentence,
  draftSharedProfiles,
  type AccessModeOption,
  type HostClient,
  type HostSnapshot,
  type SentencePart,
} from "@opensteer/client/host";
import type { ChatGrantShape, ThreadAccessMode } from "@opensteer/core";
import { useMemo, useState } from "react";
import { useHostValue } from "../ui/mobile-client-context.js";
import {
  accessLink,
  aside,
  choices,
  detail,
  note,
  toolRows,
  useAccessRead,
  useClearedTools,
  type OpenAccess,
} from "./access-settings.js";
import { deviceSymbol } from "./devices-model.js";
import type {
  NativeSettingsRow as Row,
  NativeSettingsSection as Section,
} from "./native-settings-page.types.js";

type Model = ReturnType<typeof agentAccessView>;
type Toggle = Model["devices"][number]["rows"][number];

const none: never[] = [];
const selectProfiles = (snapshot: HostSnapshot) => snapshot.browserProfiles;
const selectHomes = (snapshot: HostSnapshot) => snapshot.browserProfileHomes;
const selectMachines = (snapshot: HostSnapshot) => snapshot.machines;

/** A chat holds only what its Home says it may, and has its own modes and words for them. */
export interface ChatRules {
  readonly shape: ChatGrantShape;
  readonly modes: readonly (AccessModeOption & { readonly note: string })[];
}

/**
 * What a connected agent or a chat may use, chosen from what the person allows. `madeFor` is the
 * name of one already connected: a profile made for it is shown, not made again.
 */
export function useAgentEditor(host: HostClient | null, madeFor?: string) {
  const access = useAccessRead(host);
  const [expanded, expand] = useState<string | null>(null);
  const cleared = useClearedTools();
  /** The row whose change went last: it says that it was saved, where the person is looking. */
  const [touched, touch] = useState<string | null>(null);
  const browserProfiles = useHostValue(host, selectProfiles, none);
  const browserProfileHomes = useHostValue(host, selectHomes, undefined);
  const machines = useHostValue(host, selectMachines, none);
  const snapshot = useMemo(
    () => ({ browserProfiles, browserProfileHomes, machines }),
    [browserProfiles, browserProfileHomes, machines],
  );
  const options = useMemo(() => agentAccessOptions(snapshot, madeFor), [snapshot, madeFor]);
  const { view, status, failed } = access;
  const browser = agentBrowserOptions(snapshot);
  function sections(input: {
    draft: AgentGrantDraft;
    mode: ThreadAccessMode;
    disabled: boolean;
    onChange: (draft: AgentGrantDraft) => void;
    onMode: (mode: ThreadAccessMode) => void;
    agent: SentencePart;
    open?: OpenAccess;
    chat?: ChatRules | undefined;
    /** The last change is saved, for a page that saves each as it is made. */
    saved?: boolean;
  }): readonly Section[] {
    if (!view) return status;
    const { draft, mode, onChange, onMode, agent, open, chat } = input;
    const disabled = input.disabled || failed;
    const model = agentAccessView(view, draft, mode, options, chat?.shape);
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
    const flip = (key: string) => () => expand(expanded === key ? null : key);
    const answering = (section: Section): Section => ({
      ...section,
      rows: section.rows.map((row): Row => {
        if (row.kind !== "toggle" && row.kind !== "choice" && row.kind !== "button") return row;
        const id = `${section.key}/${row.key}`;
        const answered = {
          ...row,
          ...(input.saved && touched === id
            ? { detail: detail(row.detail, words.changeSaved) }
            : {}),
        };
        switch (answered.kind) {
          case "toggle":
            return {
              ...answered,
              onChange: (on: boolean) => {
                touch(id);
                answered.onChange(on);
              },
            };
          case "choice":
            return {
              ...answered,
              onPress: () => {
                touch(id);
                answered.onPress();
              },
            };
          case "button":
            return answered;
        }
      }),
    });
    const result: Section[] = [
      ...status,
      {
        key: "scope",
        title: words.scopeHeading,
        rows: choices(model.choices, model.scope, disabled, (c) => onChange(c.draft)),
        footer: {
          text: [model.scope === "selected" ? model.summary : null, model.warning]
            .filter(Boolean)
            .join("\n"),
        },
      },
    ];
    if (model.scope === "selected") {
      const newProfile = (homeRunnerId: string | null, value: boolean): Row => ({
        kind: "toggle",
        key: "new",
        label: agentWords("consent.browser.newProfile"),
        detail: agentWords("consent.browser.newProfile.detail"),
        value,
        disabled,
        onChange: (on) => onChange({ ...draft, newProfile: on ? { homeRunnerId } : null }),
      });
      // Chosen before the Home said where profiles can live, it goes where one goes by itself.
      const newHome = draft.newProfile
        ? (draft.newProfile.homeRunnerId ?? browser.defaultHome)
        : undefined;
      let offersDefault = false;
      let showsNew = false;
      const devices = model.devices.flatMap((device): Row[] => {
        const key = "device:" + device.deviceId;
        const machine = snapshot.machines.find((m) => m.id === device.deviceId);
        const runner = machine?.selfRunnerId ?? machine?.id;
        const holdsNew =
          model.newProfile &&
          !!runner &&
          (browser.homes === null
            ? machine?.kind === "home"
            : browser.homes.some((h) => h.runnerId === runner));
        const homeRunnerId = browser.homes === null ? null : (runner ?? null);
        const makesNew = holdsNew && newHome === homeRunnerId;
        offersDefault ||= holdsNew && homeRunnerId === browser.defaultHome;
        showsNew ||= makesNew;
        // Closed, a device still says what the agent gets there, a profile to be made included.
        const given = [
          ...(device.rows.some(({ on }) => on) ? [device.summary] : []),
          ...(makesNew ? [agentWords("consent.browser.newProfile")] : []),
        ];
        const row: Row = {
          key,
          kind: "button",
          label: device.title,
          ...(machine ? { symbol: deviceSymbol(machine) } : {}),
          ...(given.length ? { detail: given.join(", ") } : { value: device.summary }),
          expanded: expanded === key,
          onPress: flip(key),
        };
        if (expanded !== key) return [row];
        const rows: Row[] = [];
        if (device.note) rows.push(aside("note", device.note));
        if (open && device.link) rows.push(accessLink(device.link, open));
        for (const thing of device.rows) {
          const { picker, setTools } = thing;
          rows.push(toggle(thing));
          if (picker && setTools)
            rows.push(
              ...toolRows(
                { key: thing.key, name: `${thing.title}, ${device.title}` },
                picker,
                disabled,
                (tools) => onChange(setTools(tools)),
                cleared,
              ),
            );
          if (open && thing.link) rows.push(accessLink(thing.link, open));
        }
        if (holdsNew) rows.push(newProfile(homeRunnerId, makesNew));
        // Every device is in one card, so what is inside each is told apart by its device.
        return [row, ...rows.map((each) => ({ ...each, inside: true, key: `${key}/${each.key}` }))];
      });
      if (devices.length) result.push({ key: "devices", title: words.devices, rows: devices });
      const profiles = model.profiles.map(toggle);
      // No device listed here holds it: it has a switch all the same, as it is made and given.
      const canCreate = browser.homes === null || browser.homes.length > 0;
      if (model.newProfile && (draft.newProfile ? !showsNew : canCreate && !offersDefault))
        profiles.push(newProfile(browser.defaultHome, !!draft.newProfile));
      if (profiles.length) result.push({ key: "profiles", title: words.profiles, rows: profiles });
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
      const plugins = model.plugins.flatMap((plugin): Row[] => {
        const key = "plugin:" + plugin.pluginId;
        const rows: Row[] = [];
        if (plugin.note) rows.push(aside(key + ":note", plugin.note));
        /** Its accounts, then their tools: two lists, each under its own heading. */
        const heading = (at: string, label: string): Row => ({
          key: at,
          kind: "text",
          role: "heading",
          label,
        });
        if (plugin.choose) rows.push(heading(key + ":choose", plugin.choose));
        if (open && plugin.link)
          rows.push({ ...accessLink(plugin.link, open), key: key + ":open" });
        if (plugin.choose)
          plugin.sources.forEach((source, i) => {
            const sourceKey = key + ":" + i;
            rows.push({
              key: sourceKey,
              kind: "toggle",
              label: source.title,
              spoken: `${source.title}, ${plugin.title}`,
              // Off is what its switch says.
              ...(source.summary === words.off ? {} : { detail: source.summary }),
              value: source.on,
              disabled,
              onChange: (on) => onChange(source.set(on)),
            });
            if (open && source.link && !plugin.link)
              rows.push({ ...accessLink(source.link, open), key: sourceKey + ":open" });
          });
        const { all } = plugin;
        // Under all of them, so nothing moves when one is chosen. It changes the plugin, whose own
        // row says that it was saved.
        if (all)
          rows.push({
            key: key + ":everywhere",
            kind: "button",
            label: all.spoken,
            disabled,
            onPress: () => {
              touch(`plugins/${key}`);
              onChange(all.set());
            },
          });
        if (!plugin.picker)
          plugin.sources.forEach((source, i) => {
            const { picker } = source;
            if (!picker) return;
            const sourceKey = key + ":" + i;
            if (plugin.choose) rows.push(heading(sourceKey + ":tools", picker.title));
            rows.push(
              ...toolRows(
                { key: sourceKey, name: `${plugin.title}, ${source.title}` },
                picker,
                disabled,
                (scope) => onChange(source.setTools(scope)),
                cleared,
              ),
            );
          });
        if (plugin.choose && plugin.picker) rows.push(heading(key + ":tools", plugin.picker.title));
        if (plugin.open && plugin.picker)
          rows.push(
            ...toolRows(
              { key, name: plugin.title },
              plugin.picker,
              disabled,
              (scope) => onChange(plugin.setTools(scope)),
              cleared,
            ),
          );
        const shown = expanded === key;
        const opened = shown ? rows.map((each) => ({ ...each, inside: true })) : [];
        const mark = {
          definitionId: plugin.mark,
          name: plugin.title,
          ...(host ? { plugin: { hostClient: host, iconRef: plugin.iconRef } } : {}),
        };
        // Which of its accounts or computers a switch would mean, nobody could tell: it opens them,
        // whether or not one is chosen.
        if (plugin.choose)
          return [
            {
              key,
              kind: "button",
              label: plugin.title,
              mark,
              value: plugin.summary,
              // Open, its accounts or computers say which.
              ...(plugin.detail && !shown ? { detail: plugin.detail } : {}),
              expanded: shown,
              onPress: flip(key),
            },
            ...opened,
          ];
        return [
          {
            key,
            kind: "toggle",
            label: plugin.title,
            mark,
            // Off is what its switch says.
            ...(plugin.summary === words.off
              ? {}
              : { detail: detail(plugin.summary, plugin.detail) }),
            value: plugin.on,
            disabled,
            onChange: (on) => onChange(plugin.set(on)),
            ...(rows.length ? { more: { expanded: shown, onOpen: flip(key) } } : {}),
          },
          ...opened,
        ];
      });
      if (plugins.length) result.push({ key: "plugins", title: words.plugins, rows: plugins });
      if (model.other.length)
        result.push({ key: "other", title: words.savedChoices, rows: model.other.map(toggle) });
      const { tasks } = model;
      if (tasks)
        result.push({
          key: "tasks",
          title: "",
          rows: [
            {
              kind: "toggle",
              key: "tasks",
              label: tasks.title,
              detail: tasks.detail,
              disabled,
              value: tasks.on,
              onChange: (on) => onChange(tasks.set(on)),
            },
          ],
        });
    }
    if (chat)
      result.push({
        key: "mode",
        title: agentWords("consent.safety.title"),
        rows: chat.modes.map((option): Row => ({
          key: option.mode,
          kind: "choice",
          label: option.label,
          detail: option.note,
          selected: mode === option.mode,
          disabled,
          onPress: () => onMode(option.mode),
        })),
      });
    else {
      // One set elsewhere to a mode this page doesn't offer still says what it is.
      const other = !model.mode.choices.some((choice) => choice.value === mode);
      result.push({
        key: "mode",
        title: words.beforeChanges,
        rows: [
          ...(other ? [{ kind: "text" as const, key: "current", label: model.mode.label }] : []),
          ...choices(model.mode.choices, mode, disabled, (choice) => onMode(choice.value)),
        ],
        footer: { text: model.mode.note },
      });
    }
    if (!model.valid) result.push(note("invalid", agentWords("agent.tooLarge"), true));
    return result.map(answering);
  }
  return {
    sections,
    /** Its browser profiles, and where a new one can live. */
    browser,
    /**
     * The draft as it is shown, for what is sent: a new profile chosen before the Home said where
     * one can live names the device the page says it goes to.
     */
    placed: (draft: AgentGrantDraft): AgentGrantDraft =>
      draft.newProfile && draft.newProfile.homeRunnerId === null
        ? { ...draft, newProfile: { homeRunnerId: browser.defaultHome } }
        : draft,
    /** Nothing of what it may use was read yet, nor why not. */
    loading: !view && !failed,
    valid: (draft: AgentGrantDraft, mode: ThreadAccessMode, chat?: ChatRules) =>
      !failed && !!view && agentAccessView(view, draft, mode, options, chat?.shape).valid,
  };
}
