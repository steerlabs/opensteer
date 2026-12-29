import {
  agentConsentFacts,
  type AgentConsentFact,
  agentUseRows,
  agentUseWords as words,
  browserSharing,
  type AgentGrantDraft,
  type AgentThingRow,
} from "@opensteer/client/access";
import {
  draftChoosesSomething,
  phoneSentence,
  type ConnectedAgentRosterLine,
  type SentencePart,
} from "@opensteer/client/host";
import type {
  NativeSettingsRow as Row,
  NativeSettingsSection as Section,
} from "./native-settings-page.types.js";

export type AgentPresentation = {
  appearance: "consent" | "connected";
  roster: readonly ConnectedAgentRosterLine[] | null;
  connectionId?: string;
  stopped?: boolean;
};

type Input = Parameters<typeof agentUseRows>[0] &
  AgentPresentation & {
    facts: ReturnType<typeof agentConsentFacts> | null;
    expanded: boolean;
    disabled: boolean;
    onChange: (draft: AgentGrantDraft) => void;
  };

const say = (parts: readonly SentencePart[]) => phoneSentence(parts, { quoteNames: false });

/** The switches stay visible, including while the detailed access choices are closed. */
export function agentUseSection(input: Input): Section {
  const { appearance, expanded, disabled, onChange, page, view, roster, connectionId } = input;

  const model = agentUseRows(input);
  const rows: Row[] = [];
  function add(
    key: string,
    label: string,
    detail: string | null,
    rule: AgentThingRow | null,
    inside = false,
  ) {
    const common = { key, label, inside, ...(detail ? { detail } : {}) };
    if (!rule) rows.push({ ...common, kind: "text" });
    else
      rows.push({
        ...common,
        kind: "toggle",
        value: rule.on,
        disabled: disabled || rule.disabled,
        onChange: (on) => onChange(rule.set(on)),
      });
  }
  const own = model.newBrowser;
  const local =
    own?.runner && page.localBrowser(own.runner)
      ? input.machines.find((machine) => machine.selfRunnerId === own.runner)
      : null;
  const also = local ? browserSharing(view, roster, connectionId, { deviceId: local.id }) : null;
  function addFact(fact: AgentConsentFact, index: number) {
    add(fact.kind + ":" + index, say(fact.title), say(fact.detail), null);
  }
  if (own) {
    add(
      "new",
      own.title,
      say([...own.location, own.detail, ...(also ?? [])]),
      own.noComputer ? null : own,
    );
    if (own.on && own.homes.length > 1 && own.home) {
      rows.push({
        key: "home",
        kind: "chips",
        menu: true,
        inside: true,
        label: words.keepOn,
        disabled,
        value: own.home.runnerId,
        choices: own.homes.map((home) => ({ value: home.runnerId, label: home.name })),
        onChange: (value) => onChange(own.setHome(value)),
      });
    }
  }
  function profile(item: (typeof model.profiles)[number], inside: boolean) {
    const shared =
      item.on && item.direct && !item.includedWithFiles
        ? browserSharing(view, roster, connectionId, { profileId: item.profile.id })
        : null;
    add(
      "profile:" + item.profile.id,
      item.profile.name,
      [item.detail, shared && say(shared).trim()].filter(Boolean).join(" "),
      item.covered ? null : (item.rule ?? null),
      inside,
    );
  }
  if (page.scope === "selected") {
    for (const item of model.devices) {
      const { device, control, files } = item;
      const key = "device:" + device.deviceId;
      add(key, device.title, say(item.detail), control);
      if (files)
        add(key + "/files", files.title, files.detail, files.disabled ? null : files, true);
      for (const child of item.profiles) profile(child, true);
    }
    for (const child of model.loose) profile(child, false);
    if (page.tasks?.on && !page.devices.some((device) => device.main))
      add("tasks", words.mainFiles, words.tasksWithBrowsers, null);
    if (!expanded)
      input.facts?.rows.forEach((fact, index) => {
        if (
          fact.kind === "device-thing" ||
          fact.kind === "guest-browser" ||
          fact.kind === "plugin" ||
          fact.kind === "warning"
        )
          addFact(fact, index);
      });
  } else {
    const scope = page.choices.find((choice) => choice.value === "everything");
    add(
      "scope",
      page.summary,
      [expanded ? null : scope?.note, page.warning].filter(Boolean).join(" "),
      null,
    );
    // Everything has no individual device switches. Keep the command access and
    // each computer’s limits visible even while editing or after connection.
    const facts = input.facts ?? agentConsentFacts(input);
    facts.rows.forEach((fact, index) => {
      if (fact.kind === "tasks" || fact.kind === "files") addFact(fact, index);
    });
  }
  return {
    ...(appearance === "connected" && !draftChoosesSomething(input.draft)
      ? { footer: { text: words.emptyConnected } }
      : {}),
    key: "may-use",
    title:
      appearance === "consent" ? words.consent : input.stopped ? words.mayResume : words.mayUse,
    rows,
  };
}
