import { describe, expect, it } from "vitest";
import { HostClientRequestError } from "../host/client.js";
import {
  clientIssue,
  mainComputerAwayFor,
  mainComputerAwayWords,
  presentClientIssue,
  presentConnectionDetail,
  presentConnectionGate,
  presentMessageDelivery,
  type ClientIssue,
  type ClientIssueCode,
} from "./client-issue.js";
import type { ClientConnectionState } from "../connections/connection-controller.js";

describe("safe client issues", () => {
  // The words come whole from the action: a stitched "{thing} {done}" read
  // "Couldn't confirm your answer sent." and "Couldn't dismiss this ask this ask."
  it("says every outcome of an action in that action's own phrases", () => {
    const words = { action: "send your answer", done: "sent", happened: "your answer was sent" };
    const say = (issue: Parameters<typeof presentClientIssue>[0]) =>
      presentClientIssue(issue).title;
    expect(say({ code: "unconfirmed", ...words })).toBe("Couldn't confirm your answer was sent.");
    expect(say({ code: "rejected", ...words })).toBe("Couldn't send your answer.");
    expect(say({ code: "rejected", reason: "forbidden", ...words })).toBe(
      "Not sent. You don't have access.",
    );
    expect(say({ code: "not-sent", reason: "offline", ...words })).toBe(
      "Not sent. You're offline.",
    );
    expect(say({ code: "unconfirmed" })).toBe("Couldn't confirm this change.");
  });
  it("never exposes upstream messages or unknown refusal details", () => {
    for (const error of [
      new Error("PRIVATE_FILE /Users/person/secret"),
      new HostClientRequestError({
        code: "forbidden",
        message: "Bearer PRIVATE_TOKEN",
        reason: "unknown-reason",
        status: 403,
      }),
    ]) {
      const issue = clientIssue(error, { operation: "action", label: "close" });
      const presented = issue && JSON.stringify(presentClientIssue(issue));
      expect(presented).not.toMatch(/PRIVATE_|unknown-reason|Users/u);
    }
  });
  it("offers Account sign-in for a lost Account and no retry for unavailable credential storage", () => {
    const say = (issue: ClientIssue) =>
      presentConnectionGate({
        issue,
        name: "Mac mini",
        showInterruption: true,
      } as ClientConnectionState);
    expect(say({ code: "sign-in", reason: "account-required" })).toEqual({
      title: "Sign in to your Opensteer account",
      detail: "Use the account Mac mini belongs to.",
      action: "sign-in",
    });
    expect(say({ code: "login-storage-unavailable" })).toEqual({
      title: "Couldn't access sign-in storage on this device.",
      detail: null,
      action: null,
    });
  });

  it.each([
    ["device-offline", "Open Opensteer on the device and keep it open, then try again."],
    [
      "computer-app-connecting",
      "Opensteer on the device is still connecting. Try again in a moment.",
    ],
    [
      "computer-app-not-offered",
      "This device doesn't offer the app. Check for an Opensteer update on the device.",
    ],
    [
      "computer-app-approval-changed",
      "This request changed or is no longer waiting. Review the current access.",
    ],
    [
      "computer-app-definition-changed",
      "The app or its available access changed. Review it and request access again.",
    ],
    [
      "computer-app-installation-invalid",
      "Opensteer couldn't read this app's installation. Update Opensteer on the computer your agents run on.",
    ],
  ])("explains a computer app refusal (%s)", (reason, detail) => {
    const error = new HostClientRequestError({
      code: "conflict",
      message: "Unfiltered Host message",
      reason,
      status: 409,
    });
    const issue = clientIssue(error, { operation: "action", label: "answer this request" });
    expect(issue).toMatchObject({ code: "rejected", reason });
    expect(presentClientIssue({ ...issue!, done: "answered" }).title).toBe(
      `Not answered. ${detail}`,
    );
  });

  it("explains why a reminder time that passed during saving was refused", () => {
    const error = new HostClientRequestError({
      code: "bad_request",
      message: "Unfiltered Host message",
      reason: "reminder-time-passed",
      status: 400,
    });
    const issue = clientIssue(error, { operation: "action", label: "change this automation" });
    expect(presentClientIssue({ ...issue!, done: "changed" }).title).toBe(
      "Not changed. That time has passed. Choose a later time.",
    );
  });
  it("explains a stopped-computer refusal in plain words instead of the Host text", () => {
    const error = new HostClientRequestError({
      code: "conflict",
      message: "Agent work is stopped on the computer hosting this Home.",
      reason: "computer-stopped",
      status: 409,
    });
    const issue = clientIssue(error, { operation: "action", label: "start this workflow" });
    expect(issue).toMatchObject({ code: "rejected", reason: "computer-stopped" });
    expect(presentClientIssue({ ...issue!, done: "started" }).title).toBe(
      "Not started. Agents are stopped. Resume them to continue.",
    );
    expect(presentClientIssue(issue!).title).toBe(
      "Not changed. Agents are stopped. Resume them to continue.",
    );
  });
  it.each([
    [
      "chrome-update-required",
      "Not copied. Update the Opensteer extension in Chrome, then copy again.",
    ],
    [
      "browser-profile-home-unavailable",
      "Not copied. Check that the profile’s computer is online and Opensteer is open.",
    ],
    [
      "browser-profile-unavailable",
      "Not copied. This browser profile is unavailable. Check your profiles in Settings.",
    ],
    [
      "browser-placement-unavailable",
      "Not copied. No browser is available on this computer. Check your devices in Settings.",
    ],
    ["browser-placement-ambiguous", "Not copied. Choose a computer for this profile."],
    ["cloud-browser-outdated", "This cloud browser needs an update. For now, sign in on the site."],
    [
      "cloud-browser-outdated-source",
      "This cloud browser needs an update. For now, sign in on the site.",
    ],
    [
      "cloud-browser-outdated-target",
      "This cloud browser needs an update. For now, sign in on the site.",
    ],
    ["runtime-outdated", "Not copied. Update Opensteer on that computer, then copy again."],
  ])(
    "explains a browser sign-in copy refusal by its reason, never the Host's text (%s)",
    (reason, detail) => {
      const error = new HostClientRequestError({
        code: "conflict",
        message: "RAW_HOST_DETAIL_DO_NOT_SHOW",
        reason,
        status: 409,
      });
      const issue = clientIssue(error, { operation: "action", label: "copy sign-ins" });
      expect(issue).toMatchObject({ code: "rejected", reason });
      const title = presentClientIssue({ ...issue!, done: "copied" }).title;
      expect(title).toBe(detail);
      expect(title).not.toContain("RAW_HOST_DETAIL");
    },
  );
  it.each([
    [
      "bridge-anyone-grant",
      "When anyone in the conversation can message it, it can use only tasks and the plugins you choose.",
    ],
    ["bridge-needs-tasks", "A chat can only start tasks, so it always needs tasks."],
    [
      "messages-signed-out",
      "Messages on that Mac isn’t signed in to iMessage. Sign in there first.",
    ],
    ["messages-permission", "Messages is off in macOS on that Mac. Turn it on there first."],
    [
      "messages-unreachable",
      "Messages on that Mac couldn’t be reached. Open Opensteer there, then try again.",
    ],
    [
      "source-required",
      "Only an app whose folder is in Agent home can be shared. Ask an agent to move it there.",
    ],
    [
      "hosted-apps-unavailable",
      "Sign in to your Opensteer account. If you are signed in, try again later.",
    ],
    [
      "plugin-version-incompatible",
      "That version isn't compatible with this plugin's data. The current version is still active.",
    ],
    ["plugin-version-changed", "Another change to this plugin finished first. Try again."],
    ["plugin-oauth-client-secret-required", "Enter the OAuth client secret and try again."],
    ["server-secret-required", "Enter the required server secret and try again."],
  ])("says why a chat was refused by its reason, never the Host's text (%s)", (reason, detail) => {
    const error = new HostClientRequestError({
      code: "bad_request",
      message: "Unfiltered Host message",
      reason,
      status: 400,
    });
    const issue = clientIssue(error, { operation: "action", label: "save this change" });
    expect(presentClientIssue({ ...issue!, done: "saved" }).title).toBe(`Not saved. ${detail}`);
  });
  it("distinguishes slow connecting, recovering, same-computer unreachable, remote unreachable, and offline", () => {
    const base: ClientConnectionState = {
      epoch: 1,
      issue: null,
      lastConnectedAt: null,
      name: "Mac mini",
      network: "online",
      pathRevision: 0,
      phase: "connecting",
      readyRevision: 0,
      route: "connect",
      scope: null,
      showInterruption: true,
      target: "computer",
      trying: true,
      visibility: "foreground",
    };

    // Unanswered initial attempt past the quiet hold: honest progress, no Retry button.
    expect(
      presentConnectionGate({
        ...base,
        phase: "connecting",
        route: "same-computer",
        issue: { code: "connection", reason: "reconnecting", route: "same-computer" },
      }),
    ).toEqual({
      title: "Connecting to Mac mini…",
      detail: "Opensteer on this computer is taking longer than usual to respond.",
      action: null,
    });
    expect(
      presentConnectionGate({
        ...base,
        phase: "connecting",
        route: "connect",
        issue: { code: "connection", reason: "reconnecting", route: "connect" },
      }),
    ).toEqual({
      title: "Connecting to Mac mini…",
      detail: "This is taking longer than usual.",
      action: null,
    });

    // Automatic recovery without an observed unreachable failure: honest reconnecting, no Retry button.
    expect(
      presentConnectionGate({
        ...base,
        phase: "recovering",
        route: "same-computer",
        trying: false,
        issue: { code: "connection", reason: "reconnecting", route: "same-computer" },
      }),
    ).toEqual({
      title: "Reconnecting…",
      detail: "Opensteer on this computer is reconnecting on its own.",
      action: null,
    });

    // Observed unreachable failure on same-computer never blames internet connectivity.
    const localUnreachable = presentConnectionGate({
      ...base,
      phase: "recovering",
      route: "same-computer",
      trying: false,
      issue: { code: "connection", reason: "unreachable", route: "same-computer" },
    });
    expect(localUnreachable).toEqual({
      title: "Opensteer isn't responding",
      detail: "Opensteer on this computer isn't responding right now.",
      action: "retry",
    });
    expect(JSON.stringify(localUnreachable).toLowerCase()).not.toContain("internet");

    // Observed unreachable on a remote computer known not to be asleep (`asleep: false`): network outage, with Retry.
    const unreachable = {
      asleep: false,
      code: "connection",
      reason: "unreachable",
      name: "Mac mini",
      route: "connect",
    } as const;
    expect(
      presentConnectionGate({
        ...base,
        asleep: false,
        phase: "recovering",
        route: "connect",
        trying: false,
        issue: { asleep: false, code: "connection", reason: "unreachable", route: "connect" },
      }),
    ).toEqual({
      title: "Can't reach Mac mini",
      detail: "Can't reach Mac mini right now. Opensteer keeps trying.",
      action: "retry",
    });
    expect(presentClientIssue(unreachable)).toEqual({
      title: "Can't reach Mac mini",
      detail: null,
      action: "retry",
    });
    expect(presentConnectionDetail(unreachable)).toEqual({
      title: "Can't reach Mac mini",
      detail: "This device can't reach Mac mini right now. Opensteer keeps trying.",
      action: "retry",
    });
    expect(
      presentClientIssue({
        asleep: false,
        code: "not-sent",
        reason: "unreachable",
        name: "Mac mini",
      }).title,
    ).toBe("Not changed. Can't reach Mac mini.");

    // Observed unreachable on a remote computer when asleep is unknown (standalone web) or known true:
    // it is asleep, by name, with nothing to press.
    for (const asleep of [undefined, true] as const) {
      expect(
        presentConnectionGate({
          ...base,
          ...(asleep !== undefined ? { asleep } : {}),
          phase: "recovering",
          route: "connect",
          trying: false,
          issue: {
            ...(asleep !== undefined ? { asleep } : {}),
            code: "connection",
            reason: "unreachable",
            route: "connect",
          },
        }),
      ).toEqual({
        title: "Mac mini is asleep",
        detail: "Wake it to use your agents.",
        action: null,
      });
      const remoteAsleep = {
        ...(asleep !== undefined ? { asleep } : {}),
        code: "connection",
        reason: "unreachable",
        name: "Mac mini",
        route: "connect",
      } as const;
      expect(presentClientIssue(remoteAsleep).title).toBe("Mac mini is asleep");
      expect(presentConnectionDetail(remoteAsleep).title).toBe("Mac mini is asleep");
      expect(
        presentClientIssue({
          ...(asleep !== undefined ? { asleep } : {}),
          code: "not-sent",
          reason: "unreachable",
          name: "Mac mini",
        }).title,
      ).toBe("Mac mini is asleep");
    }

    // First sign-in to a discovered Home never tells the person they were signed out;
    // a real sign-out still does.
    expect(
      presentConnectionGate({
        ...base,
        phase: "blocked",
        trying: false,
        issue: { code: "sign-in", reason: "first-sign-in" },
      }),
    ).toEqual({
      title: "Sign in to Mac mini",
      detail: "Sign in to see your work.",
      action: "sign-in",
    });
    expect(
      presentConnectionGate({
        ...base,
        phase: "blocked",
        trying: false,
        issue: { code: "sign-in" },
      }),
    ).toEqual({
      title: "Sign in to Mac mini",
      detail: "You were signed out.",
      action: "sign-in",
    });

    // Offline stays honest with no retry button.
    expect(
      presentConnectionGate({
        ...base,
        phase: "recovering",
        network: "offline",
        trying: false,
        issue: { code: "connection", reason: "offline" },
      }),
    ).toEqual({
      title: "You're offline",
      detail: "Your tasks will show up when you're back online.",
      action: null,
    });

    // Pill and details reflect same-computer route without blaming the internet.
    expect(
      presentClientIssue({
        code: "connection",
        reason: "unreachable",
        name: "Mac mini",
        route: "same-computer",
      }),
    ).toEqual({
      title: "Opensteer isn't responding",
      detail: null,
      action: "retry",
    });
    expect(
      presentConnectionDetail({
        code: "connection",
        reason: "unreachable",
        name: "Mac mini",
        route: "same-computer",
      }),
    ).toEqual({
      title: "Opensteer isn't responding",
      detail: "Opensteer on this computer isn't responding right now. Opensteer keeps trying.",
      action: "retry",
    });
    expect(
      presentConnectionDetail({
        code: "connection",
        reason: "reconnecting",
        name: "Mac mini",
        route: "same-computer",
      }),
    ).toEqual({
      title: "Reconnecting…",
      detail: "Opensteer on this computer is reconnecting on its own.",
      action: null,
    });
  });

  // "Not sent. your computer didn't accept it." and "your computer needs an update"
  // started sentences in lowercase when the computer had no name to say.
  it("starts every sentence with a capital, with or without a name", () => {
    const codes: readonly ClientIssueCode[] = [
      "connection",
      "sign-in",
      "update-app",
      "update-server",
      "web-outdated",
      "access-lost",
      "open-failed",
      "read-failed",
      "refresh-failed",
      "not-sent",
      "unconfirmed",
      "rejected",
      "action-failed",
      "login-storage-unavailable",
      "draft-unsaved",
      "storage-unavailable",
      "queue-full",
      "preparation-required",
    ];
    const said: string[] = [];
    for (const name of [undefined, "Mac mini"])
      for (const target of ["computer"] as const)
        for (const route of [undefined, "same-computer", "connect"] as const)
          for (const code of codes)
            for (const reason of [undefined, "offline", "reconnecting", "unreachable"]) {
              const issue: ClientIssue = {
                code,
                target,
                ...(name ? { name } : {}),
                ...(reason ? { reason } : {}),
                ...(route ? { route } : {}),
              };
              for (const phase of ["connecting", "recovering"] as const) {
                const state = {
                  issue,
                  name: name ?? null,
                  phase,
                  route: route ?? null,
                  target,
                  showInterruption: true,
                } as ClientConnectionState;
                said.push(
                  presentConnectionGate(state).title,
                  ...(presentConnectionGate(state).detail
                    ? [presentConnectionGate(state).detail!]
                    : []),
                );
              }
              for (const words of [presentClientIssue(issue), presentConnectionDetail(issue)])
                said.push(words.title, ...(words.detail ? [words.detail] : []));
              said.push(presentMessageDelivery(issue));
            }
    const lowercase = said.filter((words) =>
      words.split(/(?<=[.?!]) /u).some((sentence) => /^[a-z]/u.test(sentence)),
    );
    expect(lowercase).toEqual([]);
  });
  it("names the computer a refused message went to", () => {
    expect(presentMessageDelivery({ code: "rejected" }, "Mac mini")).toBe(
      "Not sent. Mac mini didn't accept it.",
    );
    expect(presentMessageDelivery({ code: "rejected" })).toBe(
      "Not sent. Your computer didn't accept it.",
    );
  });

  it("shows a move refusal in the words available to Beta 0.2.121", () => {
    const error = new HostClientRequestError({
      code: "conflict",
      status: 409,
      reason: "device-asleep",
      retryable: false,
      message: "Host details",
    });
    const issue = clientIssue(error, { operation: "action", label: "move Opensteer" });
    expect(issue?.code).toBe("rejected");
    expect(presentClientIssue({ ...issue!, done: "moved" }).title).toBe(
      "Not moved. This device is asleep. Wait until it wakes, then try again.",
    );
  });

  it("presents outcome-unknown Host conflicts as unconfirmed rather than a definite rejection (M8)", () => {
    const issue = clientIssue(
      { code: "conflict", reason: "outcome-unknown", retryable: false },
      { operation: "action", label: "send your answer" },
    );
    expect(issue).toEqual({ code: "unconfirmed", action: "send your answer" });
    expect(presentClientIssue({ ...issue!, happened: "your answer was sent" })).toMatchObject({
      title: "Couldn't confirm your answer was sent.",
      action: "check",
    });
  });

  it.each([
    [400, "bad_request", undefined, "rejected", "Couldn't open this tab.", null],
    [403, "forbidden", undefined, "rejected", "Not changed. You don't have access.", null],
    [409, "conflict", "unsupported-operation", "rejected", "Couldn't open this tab.", null],
    [
      503,
      "runner_offline",
      "target-suspended",
      "action-failed",
      "Couldn't open this tab.",
      "retry",
    ],
    [503, "runner_offline", undefined, "action-failed", "Couldn't open this tab.", "retry"],
    [
      500,
      "internal",
      "transport-unreachable",
      "unconfirmed",
      "Couldn't confirm this change.",
      "check",
    ],
    [502, "internal", undefined, "unconfirmed", "Couldn't confirm this change.", "check"],
  ] as const)(
    "describes action failure %s %s %s according to the outcome",
    (status, code, reason, issueCode, title, action) => {
      const error = new HostClientRequestError({
        code,
        status,
        message: "Private Host details",
        ...(reason ? { reason } : {}),
        retryable: status === 503,
      });
      const issue = clientIssue(error, { operation: "action", label: "open this tab" });
      expect(issue?.code).toBe(issueCode);
      expect(presentClientIssue(issue!)).toMatchObject({ title, action });
    },
  );

  it("keeps transport loss and unclassified mid-action errors unconfirmed while structured runner_offline stays action-failed", () => {
    expect(
      clientIssue(new Error("Lost acknowledgement"), {
        operation: "action",
        label: "open this tab",
      })?.code,
    ).toBe("unconfirmed");
    expect(
      clientIssue(
        new HostClientRequestError({
          code: "runner_offline",
          status: 503,
          message: "Offline",
          retryable: true,
        }),
        { operation: "action", label: "open this tab" },
      )?.code,
    ).toBe("action-failed");
  });

  it.each(["invalid-response", "response-too-large"])(
    "leaves the action unconfirmed when the response is %s",
    (reason) => {
      const error = new HostClientRequestError({
        code: "internal",
        status: 502,
        reason,
        message: "The response could not be read.",
        retryable: false,
      });
      expect(clientIssue(error, { operation: "action", label: "open this tab" })?.code).toBe(
        "unconfirmed",
      );
      expect(clientIssue(error, { operation: "read", label: "tabs" })?.code).toBe("read-failed");
    },
  );

  it.each([
    ["browser-input-overload", "Not sent. The page isn't responding."],
    ["browser-tab-closed", "Not sent. This tab is closed."],
    ["browser-tab-open-failed", "Not sent. Couldn’t open this page. Try again."],
  ])("words a refused input to the page (%s)", (reason, title) => {
    expect(
      presentClientIssue({
        code: "rejected",
        action: "send that to the page",
        done: "sent",
        reason,
      }),
    ).toEqual({ title, detail: null, action: null });
  });
});

describe("the main computer while it is asleep", () => {
  const state = {
    issue: { code: "connection", reason: "unreachable", route: "connect" },
    name: "Tim's MacBook Pro",
    phase: "recovering",
    route: "connect",
    showInterruption: true,
  } as const;

  const asleepHelp = {
    label: "Can’t wake it?",
    tips: [
      "Check that it’s on and connected to the internet.",
      "Open Opensteer on it.",
      "To keep agents running, stop it from sleeping in its settings.",
    ],
  };
  const paused = {
    title: "Opensteer is paused on Tim's MacBook Pro",
    detail: "Opensteer was signed out there. Sign in on it again to start your agents.",
    waiting: "Sends when you sign in on Tim's MacBook Pro",
    help: {
      label: "Not near it?",
      tips: ["Your agents start again as soon as you sign in there with this same account."],
    },
  };

  it("says one thing by its real name, and what a waiting message says", () => {
    expect(mainComputerAwayWords("Tim's MacBook Pro")).toEqual({
      title: "Tim's MacBook Pro is asleep",
      detail: "Wake it to use your agents.",
      waiting: "Sends when Tim's MacBook Pro wakes",
      help: asleepHelp,
    });
    expect(mainComputerAwayWords(null)).toMatchObject({
      title: "Your computer is asleep",
      waiting: "Sends when your computer wakes",
    });
    expect(mainComputerAwayWords("Tim's MacBook Pro", true)).toEqual(paused);
    expect(mainComputerAwayWords(null, true)).toMatchObject({
      title: "Opensteer is paused on your computer",
      waiting: "Sends when you sign in on your computer",
    });
    // Signing in again there is with this same account, never named inside a sentence.
    expect(JSON.stringify(mainComputerAwayWords("Tim's MacBook Pro", true))).not.toContain("@");
  });

  it("never says a Cloud Computer or a server sleeps", () => {
    for (const signedOut of [false, true])
      expect(mainComputerAwayWords("k7q2", signedOut, { home: "cloud" })).toEqual({
        title: "Your Cloud Computer isn’t responding",
        detail: "It may be restarting. Try again in a minute.",
        waiting: "Sends when your Cloud Computer responds",
        help: {
          label: "Still not working?",
          tips: [
            "We haven’t checked your latest files yet.",
            "If this keeps happening, contact support from opensteer.com/help.",
          ],
        },
      });
    expect(mainComputerAwayWords("build-box", false, { home: "server" })).toMatchObject({
      title: "Can’t reach build-box",
      detail: "It may be off or offline. Try again in a minute.",
      waiting: "Sends when build-box is back",
      help: { label: "Still not working?" },
    });
  });

  it.each([
    ["updating", "Opensteer is updating"],
    ["switching", "Opensteer is switching computers"],
  ] as const)(
    "says why Opensteer went (%s) wherever it would say that it is away",
    (reason, title) => {
      const issue = { code: "connection", reason } as const;
      const words = { title, detail: "It’ll be back in a moment." };
      for (const home of ["cloud", "server", "computer"] as const) {
        expect(mainComputerAwayFor({ ...state, issue }, { home })).toMatchObject({
          ...words,
          help: { tips: ["If this keeps happening, contact support from opensteer.com/help."] },
        });
        expect(presentClientIssue({ ...issue, home })).toEqual({ ...words, action: null });
      }
      expect(
        presentConnectionGate({ ...(state as ClientConnectionState), issue }, "cloud"),
      ).toEqual({
        ...words,
        action: null,
      });
      expect(presentConnectionDetail(issue)).toEqual({ ...words, action: null });
      // Past the quiet moment only, as for any other reason.
      expect(mainComputerAwayFor({ ...state, issue, showInterruption: false })).toBeNull();
    },
  );

  it("holds only once the computer can't be reached past the quiet moment, unless known not asleep", () => {
    expect(mainComputerAwayFor(state)?.title).toBe("Tim's MacBook Pro is asleep");
    expect(mainComputerAwayFor({ ...state, asleep: true })?.title).toBe(
      "Tim's MacBook Pro is asleep",
    );
    expect(mainComputerAwayFor({ ...state, asleep: false })).toBeNull();
    expect(mainComputerAwayFor({ ...state, asleep: false, signedOut: true })).toEqual(paused);
    expect(mainComputerAwayFor({ ...state, signedOut: true })).toEqual(paused);
    // Seen awake by the Account or not, a Cloud Computer that doesn't answer isn't responding.
    expect(mainComputerAwayFor({ ...state, asleep: false }, { home: "cloud" })?.title).toBe(
      "Your Cloud Computer isn’t responding",
    );
    expect(mainComputerAwayFor(state, { home: "server" })?.title).toBe(
      "Can’t reach Tim's MacBook Pro",
    );
    expect(mainComputerAwayFor({ ...state, showInterruption: false })).toBeNull();
    expect(mainComputerAwayFor({ ...state, phase: "ready" })).toBeNull();
    expect(mainComputerAwayFor({ ...state, route: "same-computer" })).toBeNull();
    expect(
      mainComputerAwayFor({
        ...state,
        issue: { code: "connection", reason: "offline" },
      }),
    ).toBeNull();
    expect(mainComputerAwayFor({ ...state, issue: null })).toBeNull();
  });
});

it.each(["unknown-method", "unsupported"])(
  "describes %s as an unavailable feature for reads and actions",
  (reason) => {
    const failure = new HostClientRequestError({
      code: "not_found",
      reason,
      message: "missing",
      status: 404,
    });
    for (const operation of ["read", "action"] as const) {
      const issue = clientIssue(failure, { operation, label: "Voice" });
      expect(presentClientIssue(issue!)).toMatchObject({
        title: "This feature isn’t available on the computer your agents run on.",
        action: null,
      });
    }
  },
);
