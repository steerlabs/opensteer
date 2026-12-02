import {
  connectionAccessModeOptions,
  type AccessModeOption,
  agentGrantDevicesView,
  type ChromeTabGrantCatalog,
  agentWords,
  connectionModeDescriptions,
  draftNewProfileHome,
  draftSharedProfiles,
  type AgentGrantDevicesView,
  type AgentGrantDraft,
  type AppOption,
  type BrowserOptions,
  type GrantDeviceView,
  type GrantLevelRow,
  type GrantSwitchRow,
  type PluginOptions,
  agentSentence,
  phoneSentence,
  type ConnectionModeDescription,
  type SentencePart,
} from "@opensteer/client/host";
import type { AgentOptionsRead } from "@opensteer/client/react";
import type { ChatGrantShape, ThreadAccessMode } from "@opensteer/core";
import type { MachineSummary } from "@opensteer/protocol";
import type {
  NativeSettingsFooter,
  NativeSettingsRow,
  NativeSettingsSection,
} from "./native-settings-page.types.js";
import { computerSymbols } from "./settings-model.js";

/**
 * What a connected agent can use, as native Settings sections, device first: the devices
 * (each opens as a sheet of what is on it, as this app opens a list), then accounts, shared
 * Chrome tabs and Tasks. Consent and an agent's page draw the same rows from the same shared
 * model the web editor draws (`agentGrantDevicesView`).
 */
export type AgentGrantSheet = `device:${string}`;

/** A device's apps are listed whole up to this many; past it, a search and Show all. */
export const agentGrantAppsShownAtOnce = 8;

export interface AgentGrantContext {
  /** Its name (a `{ name }`), or Opensteer's words for an agent with none. */
  readonly agent: SentencePart;
  readonly home: string;
  readonly browser: BrowserOptions;
  /** The person's devices, from the snapshot. */
  readonly machines: readonly MachineSummary[];
  readonly chromeTabs?: ChromeTabGrantCatalog | undefined;
  readonly apps: AgentOptionsRead<readonly AppOption[]>;
  readonly plugins: AgentOptionsRead<PluginOptions>;
  readonly disabled: boolean;
  /** A chat's grant as the Home says it may be: only that is offered, and Tasks stays on. */
  readonly chat?: ChatGrantShape | undefined;
}

/** The shared device-first model of a draft, from what a screen holds. */
export function agentGrantView(
  context: AgentGrantContext,
  draft: AgentGrantDraft,
): AgentGrantDevicesView {
  return agentGrantDevicesView({
    draft,
    machines: context.machines,
    browser: context.browser,
    apps: context.apps.status === "ready" ? context.apps.data : null,
    plugins: context.plugins.status === "ready" ? context.plugins.data : null,
    chromeTabs: context.chromeTabs,
    chat: context.chat,
  });
}

function toggleRow(
  row: GrantSwitchRow,
  disabled: boolean,
  onChange: (draft: AgentGrantDraft) => void,
  label = row.label,
): NativeSettingsRow {
  return {
    key: row.key,
    kind: "toggle",
    label,
    ...(row.detail ? { detail: row.detail } : {}),
    value: row.on,
    disabled,
    onChange: (on) => onChange(row.set(on)),
  };
}

/**
 * A plugin, data account or local server: its switch, and, while shared where both levels
 * apply, how far as a menu row under it (Read only is said in its detail instead).
 */
function levelRows(
  row: GrantLevelRow,
  disabled: boolean,
  onChange: (draft: AgentGrantDraft) => void,
): readonly NativeSettingsRow[] {
  return [
    toggleRow(row, disabled, onChange),
    ...(row.on && row.level && row.levels.length > 1
      ? [
          {
            key: `${row.key}:level`,
            kind: "chips" as const,
            label: agentWords("grant.level.label", { thing: row.label }),
            menu: true,
            value: row.level,
            choices: [
              { value: "read", label: agentWords("consent.plugins.read") },
              { value: "read-write", label: agentWords("consent.plugins.readWrite") },
            ],
            onChange: (level: string) => onChange(row.setLevel(level as "read" | "read-write")),
          },
        ]
      : []),
  ];
}

function readFailedFooter(read: AgentOptionsRead<unknown>): NativeSettingsFooter | null {
  return read.status === "failed"
    ? {
        text: read.error,
        tone: "danger",
        link: { label: agentWords("common.tryAgain"), onPress: read.retry },
      }
    : null;
}

const placeholders = (key: string): NativeSettingsRow[] =>
  [0, 1, 2].map((index) => ({
    key: `${key}-placeholder-${index}`,
    kind: "placeholder" as const,
    label: agentWords("common.loading"),
  }));

export function agentGrantSections(
  context: AgentGrantContext & {
    readonly draft: AgentGrantDraft;
    readonly mode: ThreadAccessMode;
    readonly onScope: (scope: AgentGrantDraft["scope"]) => void;
    readonly onOpen: (sheet: AgentGrantSheet) => void;
    /** A change made on this page itself: an account, a shared Chrome, Tasks, a removed device. */
    readonly onChange: (draft: AgentGrantDraft) => void;
  },
): readonly NativeSettingsSection[] {
  const { agent, draft, disabled, onChange } = context;
  const chat = context.chat;
  const view = draft.scope === "selected" ? agentGrantView(context, draft) : null;
  const scope: NativeSettingsSection = {
    key: "scope",
    title: agentWords("consent.scope.title"),
    rows: [
      {
        key: "selected",
        kind: "choice",
        label: agentWords("consent.scope.selected.label"),
        detail: agentWords("consent.scope.selected.detail"),
        selected: draft.scope === "selected",
        disabled,
        onPress: () => context.onScope("selected"),
      },
      ...(chat !== undefined && !chat.everything
        ? []
        : [
            {
              key: "everything",
              kind: "choice" as const,
              label: agentWords("consent.scope.everything.label"),
              detail: agentWords("consent.scope.everything.detail"),
              selected: draft.scope === "everything",
              disabled,
              onPress: () => context.onScope("everything"),
            },
          ]),
    ],
    ...(view
      ? { footer: { text: view.summary } }
      : context.mode !== "full-access"
        ? { footer: { text: agentWords("consent.scope.everything.settingsNote") } }
        : {}),
  };
  if (!view) return [scope];
  const names = { profiles: context.browser.profiles.map(({ id, name }) => ({ id, name })) };
  const shared = draftSharedProfiles(draft, names);
  const offline = draftNewProfileHome(draft, context.browser);
  const sections: NativeSettingsSection[] = [scope];
  if (view.devices.length || view.removed.length || view.browserHint)
    sections.push({
      key: "devices",
      title: agentWords("grant.devices.title"),
      rows: [
        ...view.devices.map((device): NativeSettingsRow => ({
          key: device.id,
          kind: "button",
          label: device.name,
          detail: device.line ? `${device.status.label} · ${device.line}` : device.status.label,
          symbol: computerSymbols[device.glyph],
          opens: true,
          disabled,
          ...(device.status.tone === "attention" || device.status.tone === "asleep"
            ? { tone: "attention" as const }
            : {}),
          onPress: () => context.onOpen(`device:${device.id}`),
        })),
        ...view.removed.flatMap((row): NativeSettingsRow[] => [
          { key: row.key, kind: "text", label: row.label, detail: row.detail },
          {
            key: `${row.key}:remove`,
            kind: "button",
            label: `${agentWords("grant.removed.action")}: ${row.label}`,
            destructive: true,
            disabled,
            onPress: () => onChange(row.remove()),
          },
        ]),
      ],
      footer: {
        text: view.browserHint
          ? `${view.browserHint}. ${agentWords("grant.devices.caption")}`
          : agentWords("grant.devices.caption"),
      },
    });
  if (view.unplaced)
    sections.push({
      key: "unplaced",
      title: agentWords("grant.unplaced.title"),
      rows: [
        ...view.unplaced.profiles.map((row) => toggleRow(row, disabled, onChange)),
        ...view.unplaced.data.flatMap((row) => levelRows(row, disabled, onChange)),
      ],
      footer: { text: agentWords("grant.unplaced.caption") },
    });
  if (view.offersAccounts) {
    const failed = readFailedFooter(context.plugins);
    sections.push({
      key: "accounts",
      title: agentWords("grant.accounts.title"),
      rows:
        view.accounts === null
          ? failed
            ? []
            : placeholders("accounts")
          : view.accounts.length === 0
            ? [{ key: "none", kind: "text", label: agentWords("grant.accounts.none") }]
            : view.accounts.flatMap((row) => levelRows(row, disabled, onChange)),
      footer: failed ?? {
        text: view.accounts?.length
          ? `${agentWords("grant.accounts.caption")} ${agentWords("consent.plugins.footer")}${
              view.accountsMore ? ` ${agentWords("consent.plugins.more")}` : ""
            }`
          : agentWords("grant.accounts.caption"),
      },
    });
  }
  if (view.chrome && (view.chrome.rows.length || view.chrome.repair))
    sections.push({
      key: "chrome",
      title: agentWords("grant.chromeTabs.title"),
      rows: view.chrome.rows.map((row) => toggleRow(row, disabled, onChange)),
      // Every row and note is what this chat's shape offers: no pairing note where tabs can't be.
      footer: { text: view.chrome.repair ?? agentWords("grant.chromeTabs.caption") },
    });
  const resourcesFooter: NativeSettingsFooter | null =
    shared.length > 0
      ? {
          text: phoneSentence(
            agentSentence(
              "consent.browser.shareWarning",
              { agent },
              { profile: shared.join(", ") },
            ),
          ),
        }
      : draft.newProfile && offline && !offline.online
        ? {
            text: phoneSentence(
              agentSentence("consent.edge.noDeviceOnline", { agent }, { device: offline.name }),
            ),
          }
        : draft.tasks || draft.resources.length > 0 || draft.newProfile
          ? null
          : { text: phoneSentence(agentSentence("consent.scope.nothingChosen", { agent })) };
  sections.push({
    key: "tasks",
    title: agentWords("grant.tasks.title"),
    rows: [
      {
        key: "tasks",
        kind: "toggle",
        label: agentWords("consent.tasks.title"),
        detail: chat
          ? agentWords("chat.grant.tasks")
          : agentWords("consent.tasks.detail", { home: context.home }),
        value: draft.tasks,
        disabled: disabled || chat !== undefined,
        onChange: (tasks) => onChange({ ...draft, tasks }),
      },
    ],
    // The warning belongs to choosing Tasks: a chat holds it always, so it is not said there.
    ...(draft.tasks && chat === undefined
      ? {
          footer: {
            text: agentWords("consent.tasks.warning", { home: context.home }),
            tone: "danger" as const,
          },
        }
      : {}),
  });
  if (resourcesFooter)
    sections.push({ key: "grant-note", title: "", rows: [], footer: resourcesFooter });
  return sections;
}

/** A mode's words as the phone draws them, a name from outside as a name. */
function drawnDescription(description: ConnectionModeDescription): string {
  return typeof description === "string" ? description : phoneSentence(description);
}

/** The safety modes a connection may hold, in the words its mode is chosen by. */
export function agentModeSection(props: {
  readonly mode: ThreadAccessMode;
  /** What each mode means for this connection (a chat for anyone has its own). */
  readonly descriptions?: Readonly<Record<ThreadAccessMode, ConnectionModeDescription>>;
  /** The modes it may hold: a connected agent's three unless a chat's four are given. */
  readonly options?: readonly AccessModeOption[];
  readonly disabled: boolean;
  readonly onMode: (mode: ThreadAccessMode) => void;
}): NativeSettingsSection {
  return {
    key: "mode",
    title: agentWords("consent.safety.title"),
    rows: (props.options ?? connectionAccessModeOptions("agent")).map(
      (option): NativeSettingsRow => ({
        key: option.mode,
        kind: "choice",
        label: option.label,
        detail: drawnDescription((props.descriptions ?? connectionModeDescriptions)[option.mode]),
        selected: props.mode === option.mode,
        disabled: props.disabled,
        onPress: () => props.onMode(option.mode),
      }),
    ),
  };
}

/** The device a sheet is about, as the model draws it; null once it is no longer listed. */
export function agentGrantSheetDevice(
  sheet: AgentGrantSheet,
  view: AgentGrantDevicesView,
): GrantDeviceView | null {
  const id = sheet.slice("device:".length);
  return view.devices.find((device) => device.id === id) ?? null;
}

/** A device sheet's title: the device's name. */
export function agentGrantSheetTitle(device: GrantDeviceView | null): string {
  return device?.name ?? agentWords("grant.devices.title");
}

/** Whether a device sheet's apps need a search: more than it lists at once, and not all on. */
export function agentGrantSheetSearches(device: GrantDeviceView | null): boolean {
  return (
    device?.apps?.covered === null && (device.apps.rows?.length ?? 0) > agentGrantAppsShownAtOnce
  );
}

/** What is on one device, as the sections of its sheet. */
export function agentGrantSheetSections(
  sheet: AgentGrantSheet,
  context: AgentGrantContext & {
    readonly draft: AgentGrantDraft;
    readonly onChange: (draft: AgentGrantDraft) => void;
    /** The Devices page, where the person can change what the empty lists lack; null in a flow. */
    readonly onOpenDevices: (() => void) | null;
    /** What the apps are searched for, where the sheet searches them. */
    readonly query?: string;
    /** Every app is listed, past the first few. */
    readonly showAll?: boolean;
    readonly onShowAll?: () => void;
  },
): readonly NativeSettingsSection[] {
  const { agent, disabled, onChange } = context;
  const device = agentGrantSheetDevice(sheet, agentGrantView(context, context.draft));
  if (!device)
    return [
      {
        key: "gone",
        title: "",
        rows: [{ key: "gone", kind: "text", label: agentWords("grant.refused.deviceUnavailable") }],
      },
    ];
  const sections: NativeSettingsSection[] = [];
  if (device.master)
    sections.push({
      key: "master",
      title: "",
      rows: [toggleRow(device.master, disabled, onChange)],
      ...(device.covered
        ? { footer: { text: `${device.covered} ${agentWords("grant.device.stillNeeds")}` } }
        : {}),
    });
  // With everything on it shared, its one line stands for all that is under it.
  if (device.covered) return sections;
  const { profiles, apps } = device;
  if (profiles)
    sections.push({
      key: "profiles",
      title: agentWords("grant.profiles.title"),
      rows: [
        ...(profiles.newProfile
          ? [
              toggleRow(
                profiles.newProfile,
                disabled,
                onChange,
                `${profiles.newProfile.label} · ${profiles.newProfile.badge}`,
              ),
            ]
          : []),
        ...profiles.rows.map((row) => toggleRow(row, disabled, onChange)),
        ...(profiles.guest ? [toggleRow(profiles.guest, disabled, onChange)] : []),
      ],
      footer: { text: phoneSentence(agentSentence("consent.browser.pickerFooter", { agent })) },
    });
  if (apps) {
    const query = (context.query ?? "").trim().toLocaleLowerCase();
    const rows = apps.rows ?? [];
    const searching = agentGrantSheetSearches(device);
    const matching = query
      ? rows.filter((row) => row.label.toLocaleLowerCase().includes(query))
      : rows;
    const shown =
      !searching || context.showAll || query
        ? matching
        : matching.filter((row, index) => index < agentGrantAppsShownAtOnce || row.on);
    const failed = readFailedFooter(context.apps);
    sections.push({
      key: "apps",
      title: agentWords("grant.apps.title"),
      rows: [
        ...(apps.all ? [toggleRow(apps.all, disabled, onChange)] : []),
        ...(apps.covered
          ? []
          : apps.rows === null
            ? failed
              ? []
              : placeholders("apps")
            : rows.length === 0
              ? [
                  { key: "none", kind: "text" as const, label: agentWords("grant.apps.none") },
                  ...(context.onOpenDevices
                    ? [
                        {
                          key: "devices",
                          kind: "button" as const,
                          label: agentWords("consent.edge.openDevices"),
                          onPress: context.onOpenDevices,
                        },
                      ]
                    : []),
                ]
              : [
                  ...shown.map((row) => toggleRow(row, disabled, onChange)),
                  ...(query && matching.length === 0
                    ? [
                        {
                          key: "no-match",
                          kind: "text" as const,
                          label: agentWords("grant.apps.noMatch", { query: context.query!.trim() }),
                        },
                      ]
                    : []),
                  ...(shown.length < matching.length && context.onShowAll
                    ? [
                        {
                          key: "show-all",
                          kind: "button" as const,
                          label: agentWords("grant.apps.showAll", { count: rows.length }),
                          onPress: context.onShowAll,
                        },
                      ]
                    : []),
                ]),
      ],
      footer: failed ?? {
        text:
          apps.covered ??
          [
            apps.automatic ?? agentWords("grant.apps.caption"),
            rows.length ? phoneSentence(agentSentence("consent.apps.footer", { agent })) : null,
          ]
            .filter((part) => part !== null)
            .join(" "),
      },
    });
  }
  if (device.screens.length)
    sections.push({
      key: "screens",
      title: agentWords("grant.screens.title"),
      rows: device.screens.map((row) => toggleRow(row, disabled, onChange)),
      footer: { text: agentWords("grant.screens.caption") },
    });
  if (device.data.length)
    sections.push({
      key: "data",
      title: agentWords("grant.data.title"),
      rows: device.data.flatMap((row) => levelRows(row, disabled, onChange)),
      footer: { text: agentWords("grant.data.caption") },
    });
  return sections;
}
