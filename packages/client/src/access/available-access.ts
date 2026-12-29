import { sameGrantedApp, scopedPluginGrant } from "@opensteer/core";
import { broaderGrant, type AgentGrantDraft } from "../host/connected-agent-view.js";
import { appRow } from "./computer-use.js";
import { agentBrowserOptions, type BrowserOptions } from "../host/connected-agent-options.js";
import { machineSelfRunnerId } from "../host/device-projection.js";
import { deviceAccess, type AccessView, type MachineSummary } from "@opensteer/protocol";

/** Profile placement and an agent's permission to work on a machine are separate facts. */
export function browserBlocked(machine: MachineSummary | undefined, view?: AccessView | null) {
  return (
    !!machine &&
    (!!machine.refused ||
      (!!machine.access && !deviceAccess(machine.access.policy).browser) ||
      view?.devices.some((d) => d.deviceId === machine.id && d.access === "none") === true)
  );
}

export function availableBrowsers(
  snapshot: Parameters<typeof agentBrowserOptions>[0],
  view?: AccessView | null,
  refusal?: Parameters<typeof agentBrowserOptions>[1],
): BrowserOptions {
  const { machines } = snapshot;
  const browserProfileHomes = snapshot.browserProfileHomes?.filter(
    (id) =>
      !browserBlocked(
        machines.find((machine) => machineSelfRunnerId(machine) === id),
        view,
      ),
  );
  return agentBrowserOptions({ ...snapshot, browserProfileHomes }, refusal);
}

/** During review, keep any detailed limits and remove only switches that have disappeared. */
export function availableDraft(
  draft: AgentGrantDraft,
  browser: BrowserOptions,
  view: AccessView,
  machines: readonly MachineSummary[],
): AgentGrantDraft {
  if (draft.scope !== "selected") return draft;
  const allowed = (id: string | null) =>
    !id ||
    !browserBlocked(
      machines.find((m) => machineSelfRunnerId(m) === id),
      view,
    );
  const home = draft.newProfile?.homeRunnerId ?? null;
  const available =
    browser.homes === null ? home === null : browser.homes.some((h) => h.runnerId === home);
  const newProfile = available && allowed(home) ? draft.newProfile : null;
  const device = (id: string) =>
    machines.some((m) => m.id === id && m.refused)
      ? undefined
      : view.devices.find((d) => d.deviceId === id && d.access !== "none");
  const files = draft.files?.filter((id) => {
    const d = device(id);
    return d && !d.main && d.files && d.files.rule !== "refuse";
  });
  const candidates = draft.resources.map((r) => {
    if (r.kind !== "plugin" || !r.accounts) return r;
    const plugin = view.plugins.find((p) => p.pluginId === r.target.pluginId);
    const accounts = r.accounts.filter((a) =>
      plugin?.sources.some(
        ({ source, decision }) =>
          source.kind === "account" && source.accountId === a.accountId && decision !== "refuse",
      ),
    );
    return accounts.length && accounts.length !== r.accounts.length
      ? scopedPluginGrant(r.target, r.access, accounts, r.tools)
      : r;
  });
  const offered = candidates.filter((r) => {
    if (r.kind === "browser-profile")
      return browser.profiles.some((p) => p.id === r.profileId && allowed(p.homeRunnerId));
    if (r.kind === "plugin") {
      const { pluginId, deviceId } = r.target;
      const plugin = view.plugins.find((p) => p.pluginId === pluginId);
      return plugin?.sources.some(
        ({ source, decision }) =>
          decision !== "refuse" &&
          (!deviceId || (source.kind === "device" && source.deviceId === deviceId)) &&
          (source.kind !== "device" || !!device(source.deviceId)) &&
          (!r.accounts ||
            (source.kind === "account" &&
              r.accounts.some((a) => a.accountId === source.accountId))),
      );
    }
    const d = device(r.deviceId);
    if (!d) return false;
    if (r.kind === "device") return !!(d.apps || d.files || d.features.length);
    if (r.kind === "device-apps") return !!d.apps && d.apps.rule !== "refuse";
    if (r.kind === "guest-browser")
      return (
        !!(d.apps || d.files) &&
        !browserBlocked(
          machines.find((m) => m.id === r.deviceId),
          view,
        )
      );
    const app = r.app;
    return app
      ? d.apps?.set.some((entry) => sameGrantedApp(entry.app, app)) && appRow(d, app).checked
      : d.features.some((f) => f.kind === r.thing && f.decision !== "refuse");
  });
  // A restriction under a surviving broader grant must not turn into full access.
  const resources = candidates.filter(
    (r) =>
      offered.includes(r) ||
      ((r.kind === "plugin" || r.kind === "device-thing") && broaderGrant(offered, r)),
  );
  return resources.length === draft.resources.length &&
    resources.every((r, i) => r === draft.resources[i]) &&
    draft.newProfile === newProfile &&
    files?.length === draft.files?.length
    ? draft
    : { ...draft, resources, newProfile, ...(files ? { files } : {}) };
}
