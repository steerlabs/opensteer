import {
  accessCopy as words,
  agentAccessOptions,
  agentConsentFacts,
  canFoldAgentConsent,
  agentUseWords,
  availableBrowsers,
  agentSignInWarning,
  grantFromDraft,
  agentAccessView,
  agentAccessGroups,
  type AgentGrantDraft,
  type AgentAccessExpansion,
} from "@opensteer/client/access";
import {
  hostedPlaces,
  draftChoosesSomething,
  type BrowserRefusal,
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

import { agentUseSection, type AgentPresentation } from "./agent-use-rows.js";

type Model = ReturnType<typeof agentAccessView>;
type Toggle = Model["devices"][number]["rows"][number];

const none: never[] = [];
const selectProfiles = (snapshot: HostSnapshot) => snapshot.browserProfiles;
const selectHomes = (snapshot: HostSnapshot) => snapshot.browserProfileHomes;
const selectPlaces = (snapshot: HostSnapshot) => snapshot.browserPlacements;
const selectMachines = (snapshot: HostSnapshot) => snapshot.machines;
const selectIdentity = (snapshot: HostSnapshot) => snapshot.identityConfig;

/** A chat holds only what its Home says it may, and has its own modes and words for them. */
export interface ChatRules {
  readonly shape: ChatGrantShape;
  readonly modes: readonly (AccessModeOption & { readonly note: string })[];
}

/**
 * What a connected agent or a chat may use, chosen from what the person allows. `madeFor` is the
 * identity of one already connected: a profile made for it is shown, not made again.
 */
export function useAgentEditor(host: HostClient | null, madeFor?: { id: string; name: string }) {
  const access = useAccessRead(host);
  const [unfolded, unfold] = useState<AgentAccessExpansion>({});
  const [expanded, expand] = useState<string | null>(null);
  const cleared = useClearedTools();
  /** The row whose change went last: it says that it was saved, where the person is looking. */
  const [touched, touch] = useState<string | null>(null);
  const browserProfiles = useHostValue(host, selectProfiles, none);
  const browserProfileHomes = useHostValue(host, selectHomes, undefined);
  const machines = useHostValue(host, selectMachines, none);
  const identityConfig = useHostValue(host, selectIdentity, null);
  const placements = useHostValue(host, selectPlaces, none);
  const snapshot = useMemo(
    () => ({
      browserProfiles,
      browserProfileHomes,
      browserPlacements: placements,
      machines,
      identityConfig,
    }),
    [browserProfiles, browserProfileHomes, placements, machines, identityConfig],
  );
  const options = useMemo(() => agentAccessOptions(snapshot, madeFor), [snapshot, madeFor]);
  const { view, status, failed } = access;
  const [refusal, setRefusal] = useState<BrowserRefusal | null>(null);
  const browser = availableBrowsers(snapshot, view, refusal);
  const [more, setMore] = useState(false);
  function review(input: {
    presentation?: AgentPresentation;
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
  }) {
    if (!view) return { sections: status, warning: null, facts: null };
    const { draft, mode, onChange, onMode, agent, open, chat } = input;
    const disabled = input.disabled || failed;
    const model = agentAccessView(
      view,
      draft,
      mode,
      { ...options, showsTaskFiles: !!input.presentation },
      chat?.shape,
    );
    const groups = chat ? null : agentAccessGroups(model, unfolded, expanded);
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
    const presentation = input.presentation;
    const facts =
      presentation?.appearance === "consent"
        ? agentConsentFacts({
            page: model,
            draft,
            browser,
            view,
            machines,
            roster: presentation.roster,
          })
        : null;
    const finish = (sections: readonly Section[]) => ({
      sections,
      facts,
      warning: facts?.signInWarning ?? null,
    });
    const canFold = !facts || canFoldAgentConsent(facts);
    const showDetails = more || !canFold;
    const main = presentation
      ? agentUseSection({
          ...presentation,
          view,
          page: model,
          draft,
          browser,
          machines,
          cloudProfiles: new Set(hostedPlaces(placements).map((p) => p.profileId)),
          disabled,
          onChange,
          facts,
          expanded: showDetails,
        })
      : null;
    const result: Section[] = [...status];
    if (main) result.push(main);
    if (main && !chat) {
      result.push(reviewMode());
      if (canFold)
        result.push({
          key: "options",
          title: "",
          rows: [
            {
              key: "more",
              kind: "button",
              expanded: showDetails,
              disabled,
              label: showDetails
                ? agentUseWords.less
                : facts
                  ? agentUseWords.moreAccess
                  : agentUseWords.more,
              onPress: () => setMore(!more),
            },
          ],
        });
      if (!showDetails) return finish(result.map(answering));
    }
    const wholeChat = chat && model.scope === "everything";
    result.push({
      key: "scope",
      title: words.scopeHeading,
      rows: choices(model.choices, model.scope, disabled, (c) => onChange(c.draft)),
      footer: {
        text: [
          model.scope === "selected" ? model.summary : null,
          wholeChat ? agentUseWords.everyBrowser : null,
          wholeChat && mode === "full-access" ? agentUseWords.settings : null,
          !main && model.scope === "everything" ? model.tasks?.detail : null,
          model.warning,
        ]
          .filter(Boolean)
          .join("\n"),
      },
    });
    if (model.scope === "selected") {
      const profiles: Row[] = [];
      if (!main && model.newProfile) {
        const homes = browser.homes ?? [{ runnerId: null, name: "" }];
        const newHome = draft.newProfile
          ? (draft.newProfile.homeRunnerId ?? browser.defaultHome)
          : undefined;
        for (const home of homes) {
          const homeRunnerId = home.runnerId;
          const consent = model.browserConsent(homeRunnerId);
          const label = agentWords("consent.browser.newProfile");
          profiles.push({
            kind: "toggle",
            key: `device:${homeRunnerId}/new`,
            label: home.name ? `${label} · ${home.name}` : label,
            detail: !consent
              ? agentWords("consent.browser.newProfile.detail")
              : phoneSentence(agentSentence(consent, { agent })),
            value: newHome === homeRunnerId,
            disabled,
            onChange: (on) =>
              onChange({ ...draft, newProfile: on ? model.newBrowser(homeRunnerId) : null }),
          });
        }
      }
      if (!main) profiles.push(...model.profiles.map(toggle));
      if (profiles.length) result.push({ key: "profiles", title: words.profiles, rows: profiles });

      function disclosure(key: "devices" | "plugins"): Row[] {
        const group = groups?.[key];
        return group
          ? [
              {
                key: "more",
                kind: "button",
                label: group.label,
                ...(!group.expanded ? { value: words.preset.none } : {}),
                expanded: group.expanded,
                onPress: () => {
                  if (group.closeEditor) expand(null);
                  unfold(group.next);
                },
              },
            ]
          : [];
      }
      function deviceRows(device: Model["devices"][number]): Row[] {
        const key = "device:" + device.deviceId;
        const machine = snapshot.machines.find((m) => m.id === device.deviceId);
        const row: Row = {
          key,
          kind: "button",
          label: device.title,
          ...(machine ? { symbol: deviceSymbol(machine) } : {}),
          ...(device.rows.some(({ on }) => on)
            ? { detail: expanded === key ? device.summary : (device.detail ?? device.summary) }
            : { value: device.summary }),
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
        // Every device is in one card, so what is inside each is told apart by its device.
        return [row, ...rows.map((each) => ({ ...each, inside: true, key: `${key}/${each.key}` }))];
      }
      const devices = (groups?.devices.items ?? model.devices).flatMap((d) =>
        d ? deviceRows(d) : disclosure("devices"),
      );
      if (devices.length) result.push({ key: "devices", title: words.devices, rows: devices });
      const shared = draftSharedProfiles(draft, { profiles: snapshot.browserProfiles });
      if (!main && shared.length)
        result.push(
          note(
            "shared",
            phoneSentence(
              agentSentence(
                "consent.browser.shareWarning",
                { agent },
                { profile: shared.join(", "), warning: words.signInWarning(shared.length) },
              ),
            ),
          ),
        );
      const plugins = (groups?.plugins.items ?? model.plugins).flatMap((plugin): Row[] => {
        if (!plugin) return disclosure("plugins");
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
              ...(source.summary === words.preset.none ? {} : { detail: source.summary }),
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
            ...(plugin.summary === words.preset.none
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
    else if (!main) result.push(reviewMode());
    function reviewMode(): Section {
      // One set elsewhere to a mode this page doesn't offer still says what it is.
      const other = !model.mode.choices.some((choice) => choice.value === mode);
      return {
        key: "mode",
        title: words.beforeChanges,
        rows: [
          ...(other ? [{ kind: "text" as const, key: "current", label: model.mode.label }] : []),
          ...choices(model.mode.choices, mode, disabled, (choice) => onMode(choice.value)),
        ],
        ...(!main || draftChoosesSomething(draft) ? { footer: { text: model.mode.note } } : {}),
      };
    }
    if (!model.valid) result.push(note("invalid", agentWords("agent.tooLarge"), true));
    return finish(result.map(answering));
  }
  return {
    review,
    sections: (input: Parameters<typeof review>[0]) => review(input).sections,
    view,
    machines,
    tokenWarning: (draft: AgentGrantDraft) =>
      agentSignInWarning(grantFromDraft(draft), "connection.token.create", machines),
    more,
    access,
    collapse: () => setMore(false),
    /** Its browser profiles, and where a new one can live. */
    browser,
    noBrowserRoom:
      browser.homes === null
        ? refusal !== null && refusal.placements === placements
        : !!browser.noRoom,
    refuseBrowser: (runnerId: string | null) => setRefusal({ runnerId, placements }),
    /**
     * The draft as it is shown, for what is sent: a new profile chosen before the Home said where
     * one can live names the device the page says it goes to.
     */
    placed: (draft: AgentGrantDraft): AgentGrantDraft =>
      draft.newProfile && draft.newProfile.homeRunnerId === null
        ? { ...draft, newProfile: { ...draft.newProfile, homeRunnerId: browser.defaultHome } }
        : draft,
    /** Nothing of what it may use was read yet, nor why not. */
    loading: !view && !failed,
    valid: (draft: AgentGrantDraft, mode: ThreadAccessMode, chat?: ChatRules) =>
      !failed && !!view && agentAccessView(view, draft, mode, options, chat?.shape).valid,
  };
}
