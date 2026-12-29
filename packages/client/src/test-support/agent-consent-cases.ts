import { controlWords, type AccessView } from "@opensteer/protocol";
import {
  agentAccessOptions,
  agentAccessView,
  agentConsentFacts,
  agentUseWords,
  availableBrowsers,
  draftFromGrant,
  previewAccessChange,
  type AgentConsentFact,
  type AgentGrantDraft,
} from "../access/index.js";

/** One Cloud Computer and its existing profile, as a consent or the agent’s page sees it. */
export function agentBrowserRoom(runnerId: string, hostedRoom: number | undefined) {
  return {
    browserProfileHomes: [runnerId],
    browserPlacements: [
      {
        kind: "runner" as const,
        runnerId,
        label: "Cloud Computer",
        available: true,
        environmentIds: [],
        runtimeId: null,
        hosted: { browserId: "main", computerId: runnerId, profileId: "bpr_cloud" },
        hostedRoom,
      },
    ],
  };
}

export const unverifiedChatGPT = {
  clientName: "ChatGPT",
  redirectUri: "https://chatgpt.com/oauth/callback",
  identityAtConsent: {
    kind: "unverified",
    clientName: "ChatGPT",
    isLoopback: false,
    redirectOrigin: "https://chatgpt.com",
    directoryRevision: null,
    recordedAt: "2026-11-30T12:00:00.000Z",
  },
} as const;

interface Example {
  draft: AgentGrantDraft;
  includes: string[];
  warning: string | null;
}

/** Both clients render these same proposals from the seeded Home. Every kind
 * needs an example, including consequences that come with a broader switch. */
export function agentConsentCases(
  snapshot: Parameters<typeof agentAccessOptions>[0],
  source: AccessView,
) {
  const deviceId = source.devices.find((device) => device.main)!.deviceId;
  const view = previewAccessChange(source, {
    kind: "app",
    deviceId,
    app: { bundleId: "com.google.Chrome", displayName: "Google Chrome", teamId: null },
    rule: "allow",
  });
  const browser = availableBrowsers(snapshot, view);
  const options = agentAccessOptions(snapshot);
  const pageFor = (draft: AgentGrantDraft) => agentAccessView(view, draft, "full-access", options);
  const empty = draftFromGrant({ scope: "selected", tasks: false, resources: [] });
  const page = pageFor(empty);
  const main = page.devices.find((d) => d.main)!;
  const air = page.devices.find((d) => d.title === "Alex's MacBook Pro")!;
  const phone = page.devices.find((d) => d.title === "Work iPhone")!;
  const linear = (draft: AgentGrantDraft) =>
    pageFor(draft).plugins.find((p) => p.title === "Linear")!;
  const plugin = linear(empty).sources.reduce(
    (draft, _, index) => linear(draft).sources[index]!.set(true),
    empty,
  );
  const profiles = browser.profiles.filter((profile) => profile.device?.name === main.title);
  const first = profiles[0]!;
  const second = profiles[1]!;
  const single = "It can use and copy every sign-in in this browser.";
  const all = "It can use and copy every sign-in in every browser you allow.";
  const tasks = agentUseWords.tasksWithBrowsers;
  const browserApps = "In browser apps it can use every site you’re signed in to.";
  const examples: Record<AgentConsentFact["kind"], [Example, ...Example[]]> = {
    "new-browser": [
      {
        draft: { ...empty, newProfile: { homeRunnerId: browser.defaultHome } },
        includes: ["A browser of its own", main.title, "Starts signed out."],
        warning: null,
      },
    ],
    "browser-profile": [
      {
        draft: { ...empty, resources: [first.resource] },
        includes: [first.name, main.title],
        warning: single,
      },
      {
        draft: { ...empty, resources: [first.resource, second.resource] },
        includes: [first.name, second.name],
        warning: all,
      },
    ],
    device: [
      {
        draft: main.whole.set(true),
        includes: [
          main.title,
          "allowed apps, plugins and all browsers, even new ones",
          browserApps,
          controlWords.apps,
        ],
        warning: all,
      },
      {
        draft: phone.whole.set(true),
        includes: [phone.title, "whole screen", "phone data", controlWords.screen],
        warning: null,
      },
    ],
    "device-apps": [
      {
        draft: main.computerUse!.set(true),
        includes: [
          main.title,
          "Use all allowed apps as you",
          "Notes",
          browserApps,
          controlWords.apps,
        ],
        warning: null,
      },
    ],
    "guest-browser": [
      {
        draft: main.rows.find((r) => r.title === "Opensteer’s browser")!.set(true),
        includes: ["Opensteer’s browser on " + main.title],
        warning: null,
      },
    ],
    "device-thing": [
      {
        draft: main.rows.find((r) => r.title === "Notes")!.set(true),
        includes: ["Notes on " + main.title, controlWords.apps],
        warning: null,
      },
      {
        draft: main.rows.find((r) => r.title === "Google Chrome")!.set(true),
        includes: ["Google Chrome on " + main.title, controlWords.apps],
        warning: null,
      },
      {
        draft: phone.rows.find((r) => r.title === "Screen")!.set(true),
        includes: ["Screen on " + phone.title, controlWords.screen],
        warning: null,
      },
    ],
    files: [
      {
        draft: { ...empty, files: [air.deviceId] },
        includes: [air.title, "Selected folders only. Commands are off."],
        warning: null,
      },
    ],
    tasks: [
      {
        draft: { ...empty, tasks: true },
        includes: ["Files and commands · everything on this Mac", tasks],
        warning: null,
      },
    ],
    plugin: [{ draft: plugin, includes: ["Linear", "All tools"], warning: null }],
    everything: [
      {
        draft: { ...empty, scope: "everything" },
        includes: [
          "Everything I’ve allowed",
          "devices, apps and plugins you allow later",
          tasks,
          controlWords.everything,
        ],
        warning: all,
      },
    ],
    none: [{ draft: empty, includes: [], warning: null }],
    mode: [{ draft: { ...empty, tasks: true }, includes: ["without asking"], warning: null }],
    warning: [
      {
        draft: { ...main.whole.set(true), tasks: true },
        includes: [main.title, controlWords.apps, tasks],
        warning: all,
      },
    ],
  };
  const cases = Object.entries(examples).flatMap(([kind, entries]) =>
    entries.map(({ draft, includes, warning }) => {
      const facts = agentConsentFacts({
        page: pageFor(draft),
        draft,
        browser,
        view,
        machines: snapshot.machines,
      });
      return { kind, draft, includes, warning, facts };
    }),
  );
  return { view, browser, cases };
}
