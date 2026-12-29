import { agentGrantResourceKey, type AgentGrantResource } from "@opensteer/core";
import type { AccessView, MachineSummary } from "@opensteer/protocol";
import type { BrowserOptions } from "../host/connected-agent-options.js";
import type { ConnectedAgentRosterLine } from "../host/connected-agent-roster.js";
import { machineSelfRunnerId } from "../host/device-projection.js";
import { grantFromDraft, type AgentGrantDraft } from "../host/connected-agent-view.js";
import { named, type SentencePart } from "../host/sentence-parts.js";
import type { agentAccessView } from "./agents.js";
import {
  agentDeviceDetail,
  agentFilesDetail,
  agentNewBrowser,
  agentSignInWarning,
  agentUseWords,
  browserSharing,
  filesTitle,
} from "./agent-use.js";
import { accessCopy as words } from "./copy.js";

export interface AgentConsentFact {
  kind:
    | AgentGrantResource["kind"]
    | "new-browser"
    | "tasks"
    | "files"
    | "everything"
    | "warning"
    | "mode"
    | "none";
  title: readonly SentencePart[];
  detail: readonly SentencePart[];
}

/** Describe the actual grant, never the previous choices behind an Everything grant.
 * Unknown entries or limits the short rows cannot express keep the editor open. */
export function agentConsentFacts({
  page,
  draft,
  browser,
  view,
  machines,
  roster = null,
}: {
  page: ReturnType<typeof agentAccessView>;
  draft: AgentGrantDraft;
  browser: BrowserOptions;
  view: AccessView;
  machines: readonly MachineSummary[];
  roster?: readonly ConnectedAgentRosterLine[] | null;
}) {
  const rows: AgentConsentFact[] = [];
  let complete = page.valid && !page.other.length;
  const everything = draft.scope === "everything";
  const main = view.devices.find((device) => device.main);
  const add = (
    kind: AgentConsentFact["kind"],
    title: readonly SentencePart[],
    detail: readonly SentencePart[] = [],
  ) => rows.push({ kind, title, detail });
  if (everything) {
    const scope = page.choices.find((choice) => choice.value === "everything");
    add("everything", [page.summary], [scope?.note ?? words.scope[0].note]);
  } else {
    if (draft.newProfile) {
      const own = agentNewBrowser(page, browser, draft);
      if (!own || (draft.newProfile.homeRunnerId && !own.home)) complete = false;
      else {
        const local =
          own.runner && page.localBrowser(own.runner)
            ? machines.find((m) => machineSelfRunnerId(m) === own.runner)
            : null;
        add("new-browser", own.home ? [own.title, " on ", named(own.home.name)] : [own.title], [
          own.detail,
          ...(local ? (browserSharing(view, roster, undefined, { deviceId: local.id }) ?? []) : []),
        ]);
      }
    }
    for (const r of draft.resources) {
      switch (r.kind) {
        case "browser-profile": {
          const p = browser.profiles.find((p) => p.id === r.profileId);
          if (!p) complete = false;
          else
            add(
              r.kind,
              p.device ? [named(p.name), " on ", named(p.device.name)] : [named(p.name)],
              browserSharing(view, roster, undefined, { profileId: p.id }) ?? [],
            );
          break;
        }
        case "device":
        case "device-apps": {
          const device = page.devices.find((d) => d.deviceId === r.deviceId);
          if (!device || !(r.kind === "device" ? device.whole : device.computerUse)?.on)
            complete = false;
          else add(r.kind, [named(device.title)], agentDeviceDetail(device));
          break;
        }
        case "guest-browser":
        case "device-thing": {
          const device = page.devices.find((d) => d.deviceId === r.deviceId);
          const row = device?.rows.find((item) => item.key === agentGrantResourceKey(r));
          if (!device || !row?.on || (r.kind === "device-thing" && r.tools)) {
            complete = false;
            break;
          }
          const readOnly = r.kind === "device-thing" && r.access === "read";
          add(
            r.kind,
            [named(row.title), " on ", named(device.title)],
            readOnly ? [words.readOnly] : row.detail ? [row.detail] : [],
          );
          break;
        }
        case "plugin": {
          const plugin = page.plugins.find((p) => p.pluginId === r.target.pluginId);
          if (
            !plugin?.on ||
            r.tools ||
            r.accounts?.some(
              (account) =>
                account.tools ||
                !plugin.sources.some(
                  ({ on, source }) =>
                    on && source.kind === "account" && source.accountId === account.accountId,
                ),
            ) ||
            (r.target.deviceId &&
              !plugin.sources.some((s) => s.on && s.target.deviceId === r.target.deviceId))
          )
            complete = false;
          break;
        }
        default: {
          const unknown: never = r;
          void unknown;
          complete = false;
        }
      }
    }
    for (const plugin of page.plugins) {
      if (!plugin.on) continue;
      const detail: SentencePart[] = [];
      for (const source of plugin.sources.filter((s) => s.on)) {
        if (detail.length) detail.push(" · ");
        if (source.source.kind !== "plugin") detail.push(named(source.title), " · ");
        detail.push(source.summary);
      }
      add("plugin", [named(plugin.title)], detail);
    }
  }
  // Whole computers include their files. Only Tasks reach the main computer
  // in a selected grant. Never read stale selections behind Everything.
  const files = new Set<string>(everything ? [] : draft.files);
  if (everything) {
    for (const d of view.devices) {
      if (!d.main && d.files && d.access !== "none" && d.files.rule !== "refuse")
        files.add(d.deviceId);
    }
  } else {
    for (const d of page.devices) {
      if (d.whole.on && !d.main && d.access.files) files.add(d.deviceId);
    }
  }
  for (const id of files) {
    const d = view.devices.find((device) => device.deviceId === id);
    if (!d?.files || d.main) complete = false;
    else add("files", [filesTitle(d), " · ", named(d.name)], [agentFilesDetail(d)]);
  }
  if (everything || draft.tasks) {
    add(
      "tasks",
      [main ? filesTitle(main) : agentUseWords.mainFiles],
      [main ? agentFilesDetail(main) : agentUseWords.tasksWithBrowsers],
    );
  }
  if (!rows.length) add("none", ["Nothing selected"]);
  if (page.warning) add("warning", [page.warning]);
  if (
    everything ||
    draft.resources.length ||
    draft.tasks ||
    draft.files?.length ||
    draft.newProfile
  ) {
    add("mode", [page.mode.note]);
  }
  return {
    rows,
    complete,
    signInWarning: agentSignInWarning(grantFromDraft(draft), "connection.authorize", machines),
  };
}

/** Call on each render, including after access on a device changes during review. */
export function canFoldAgentConsent(facts: ReturnType<typeof agentConsentFacts>) {
  return facts.complete && !facts.rows.some((row) => row.kind === "none");
}
