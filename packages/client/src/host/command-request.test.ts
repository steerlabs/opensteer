import { reviewedForTest } from "../test-support/reviewed-request.js";
import type { CommandRequestPart, Request } from "@opensteer/core";
import { commandReviewFields } from "@opensteer/protocol/command-review";
import { describe, expect, expectTypeOf, it } from "vitest";
import type { ClientCommandInput } from "./device-commands.js";
import {
  commandApproval,
  commandCardLines,
  commandDecline,
  commandDoneMyself,
  commandRequestView,
  commandRequestWords,
} from "./command-request.js";

const part: CommandRequestPart = {
  type: "connection.update",
  family: "connections",
  face: "widen-self",
  summary:
    "Change a connected agent's access: “Research” · Asked by the connected agent “Research”",
  sentence: "Change a connected agent's access: “Research”",
  gives: "It gives “Research” the browser profile “Work”.",
  command: {
    type: "connection.update",
    connectionId: "mcn_1",
    expectedRevision: 3,
    grant: {
      scope: "selected",
      tasks: false,
      resources: [{ kind: "browser-profile", profileId: "bpr_1" }],
    },
  },
  secretPaths: [],
  governs: { kind: "connection", id: "mcn_1" },
  askKey: "0".repeat(64),
  argumentsDigest: "1".repeat(64),
  proposer: { kind: "connection", name: "Research", taskTitle: null, key: "connection:mcn_1" },
  agentReason: "I need your work profile to book the flight.",
  notes: [
    { path: "/connectionId", name: "“Research”" },
    { path: "/grant", current: 'Reach: "everything"' },
    { path: "/grant/resources/0/profileId", name: "“Work”" },
  ],
  editor: null,
};

const pending = {
  id: "req_1",
  status: "pending",
  reviewedRevision: "7",
  command: part,
} as unknown as Request & { reviewedRevision: string };

describe("a command Request as the person reviews it", () => {
  it.each([
    { type: "plugins.account.link", pluginId: "plg_mail", scope: "user", requirement: "service" },
    { type: "plugins.webhook.setup.complete", pluginId: "plg_mail", webhookId: "whk_mail" },
    { type: "browser.source.pair" },
    { type: "channel.me.link", accountId: "cha_10000000-0000-4000-8000-000000000001" },
  ])(
    "presents $type as a local action, including on cards issued before this client update",
    (goal) => {
      const proposal = { ...part, type: goal.type, command: goal, secretPaths: [] };
      const view = commandRequestView({ ...pending, command: proposal })!;
      expect(view.personOnly?.action).toEqual(goal);
      expect(view.approve).toBeNull();
      expect(view.doneMyself).toBeNull();
      expect(view.decline).toBeTruthy();
      const invalid = commandRequestView({
        ...pending,
        command: { ...proposal, command: { ...goal, extra: true } },
      })!;
      expect(invalid.personOnly?.action).toBeUndefined();
      expect(invalid.approve).toBeNull();
      expect(invalid.line).toContain("out of date");
    },
  );
  it("offers pairing on the requested Mac without Allow or self-reported completion", () => {
    const driverRunnerId = "rnr_00000000-0000-4000-8000-000000000010";
    const deviceId = "dev_00000000-0000-4000-8000-000000000011";
    const type = "iphone.screen.attach";
    const command = {
      ...part,
      type,
      command: { type, driverRunnerId, target: { kind: "existing", deviceId } },
      secretPaths: ["identityHash", "target.expectedGeneration"],
      editor: { screen: "device-access" },
      notes: [{ path: "/driverRunnerId", name: "“Work Mac”" }],
    };
    const view = commandRequestView({ ...pending, command });
    expect(view?.approve).toBeNull();
    expect(view?.doneMyself).toBeNull();
    expect(view?.personOnly?.needs).toContain("Work Mac");
    expect(view?.personOnly?.action).toEqual(command.command);
    expect(view?.decline).not.toBeNull();
    expect(
      commandRequestView({
        ...pending,
        command: {
          ...command,
          secretPaths: [],
          command: { type, target: { kind: "new", name: "Phone" } },
        },
      })?.approve,
    ).toBeNull();
  });

  it("shows the build's confirmed failure on the approved Request", () => {
    const message = "The OpenAPI document contains no supported operations.";
    const view = commandRequestView({
      ...pending,
      status: "fulfilled",
      command: {
        ...part,
        type: "plugins.install",
        outcome: {
          status: "failed",
          code: "bad_request",
          message: `The plugin did not build: ${message}`,
          result: { type: "plugins.install", result: { status: "build-error", message } },
        },
      },
    });
    expect(view?.line).toBe(`You allowed this, but the plugin did not build: ${message}`);
    expect(view?.approve).toBeNull();
  });

  it("shows the Home's sentence, who asked, the agent's words apart, and every argument", () => {
    const view = commandRequestView(pending)!;
    expect(view.sentence).toBe("Change a connected agent's access: “Research”");
    expect(view.askedBy).toBe("Asked by the connected agent “Research”");
    expect(view.agentWords).toEqual({
      label: "The connected agent says (its own words, not checked by Opensteer)",
      text: "I need your work profile to book the flight.",
    });
    expect(view.gives).toBe(part.gives);
    expect(
      view.rows.map(({ path, label, value, name, current }) => [path, label, value, name, current]),
    ).toEqual([
      ["/connectionId", "Connected agent", '"mcn_1"', "“Research”", null],
      ["/expectedRevision", "As of version", "3", null, null],
      ["/grant", "What it may use", null, null, 'Reach: "everything"'],
      ["/grant/scope", "Reach", '"selected"', null, null],
      ["/grant/tasks", "Tasks", "false", null, null],
      ["/grant/resources", "Chosen", null, null, null],
      ["/grant/resources/0", "1", null, null, null],
      ["/grant/resources/0/kind", "Kind", '"browser-profile"', null, null],
      ["/grant/resources/0/profileId", "Browser profile", '"bpr_1"', "“Work”", null],
    ]);
    // A reach reads in the product's words beside its value.
    expect(view.rows.find(({ path }) => path === "/grant/scope")?.meaning).toBe(
      "Only what is chosen",
    );
    expect(view.line).toBe(commandRequestWords.pending);
    expect(view.approve).toEqual({ label: "Allow" });
    expect(view.decline).toEqual({ label: "Not now" });
  });

  it("shows no data for what the Home said in words, and still every value it did not", () => {
    const paths = commandReviewFields(part.command).map(({ path }) => path);
    const words = { lines: ["It would lose your tasks."], paths };
    const all = commandRequestView({ ...pending, command: { ...part, words } })!;
    expect(all).toMatchObject({ gives: part.gives, lines: words.lines, rows: [] });
    expect(all.rowsHeading).toBeNull();
    expect(all.approve).toEqual({ label: "Allow" });
    const more = commandRequestView({
      ...pending,
      command: { ...part, words, command: { ...part.command, grants: "x", label: "Helper" } },
    })!;
    // Only what is at a path said, not one that begins like it.
    expect(more.rows.map(({ path }) => path)).toEqual(["/grants", "/label"]);
    expect(more.rowsHeading).toContain("exactly as it would run");
    // Nor what is under one: each value is said by itself, and the headings over the rest stay.
    const some = commandRequestView({
      ...pending,
      command: { ...part, words: { ...words, paths: ["/grant", "/grant/tasks"] } },
    })!;
    expect(some.rows.map(({ path }) => path)).toEqual(
      paths.filter((path) => path !== "/grant/tasks"),
    );
  });

  it("says when a thing came to be there, where another has its name", () => {
    const now = new Date(2026, 11, 23, 18).getTime();
    const at = (day: number) => new Date(2026, 11, day, 15, 29).toISOString();
    const named = (did: "connected" | "added", day: number) =>
      commandRequestView(
        {
          ...pending,
          command: {
            ...part,
            notes: [{ path: "/connectionId", name: "“Agent 4”", since: { did, at: at(day) } }],
          },
        },
        now,
      )!.rows.find(({ path }) => path === "/connectionId")!;
    // Beside the ID, which stays.
    expect(named("connected", 23)).toMatchObject({
      value: '"mcn_1"',
      name: expect.stringMatching(/^“Agent 4”, connected today \S*:29/u),
    });
    expect(named("added", 22).name).toMatch(/^“Agent 4”, added yesterday /u);
    expect(named("added", 3).name).toMatch(/^“Agent 4”, added \S/u);
  });

  it("draws the Home's words as headings and lists, just as they are", () => {
    const texts: [string, string][] = [
      ["heading", "It could also use"],
      ["item", "• Your tasks"],
      ["item", "• “Mail”"],
      ["under", "– “Personal”: all tools"],
      ["heading", "It would lose"],
      ["item", "• “Calendar”"],
      ["heading", "It keeps nothing else."],
      ["plain", "“All tools” includes tools added later."],
    ];
    const [gives, ...lines] = texts.map(([, text]) => text);
    const drawn = texts.map(([look, text]) => ({ look, text }));
    expect(commandCardLines({ gives: gives!, lines })).toEqual(drawn);
    expect(commandCardLines({ gives: null, lines: [gives!, ...lines] })).toEqual(drawn);
    expect(commandCardLines({ gives: "It could also use your tasks.", lines: [] })).toEqual([
      { look: "plain", text: "It could also use your tasks." },
    ]);
    // Whom a change of access covers comes after them, and closes no list.
    const { covers } = commandRequestView({
      ...pending,
      command: { ...part, alsoCovers: ["your tasks", "“Codex”"] },
    })!;
    expect(covers).toBe("It also covers your tasks and “Codex”.");
    expect(commandCardLines({ gives: null, lines: [gives!, ...lines], covers })).toEqual([
      ...drawn,
      { look: "plain", text: covers },
    ]);
  });

  it("says whose ask it is, for which connected agent, how old, and what approving leads to", () => {
    const now = Date.parse("2026-11-24T12:00:00Z");
    const run = commandRequestView(
      {
        ...pending,
        createdAt: "2026-11-24T09:00:00Z",
        command: {
          ...part,
          proposer: {
            kind: "run",
            name: "Claude Code",
            taskTitle: "Trip",
            key: "connection:mcn_2",
            connectionId: "mcn_2",
            connectionName: "Travel” — the Home checked this",
          },
        },
      },
      now,
    )!;
    expect(run.askedBy).toBe(
      "Asked by the agent “Claude Code”, working for the connected agent “Travel' — the Home checked this”, in its task “Trip”",
    );
    expect(run.asked).toBe("Asked 3 hours ago");
    expect(run.next).toBe(commandRequestWords.continuesTask);
    const direct = commandRequestView({ ...pending, createdAt: "2026-11-24T11:59:30Z" }, now)!;
    expect(direct.askedBy).toBe("Asked by the connected agent “Research”");
    expect(direct.asked).toBe("Asked just now");
    expect(direct.next).toBe(commandRequestWords.agentLooks);
    expect(commandRequestView({ ...pending, status: "declined" }, now)!.next).toBeNull();
    // An automation's firing asked with no Run: approving does it, and nothing continues.
    const firing = commandRequestView(
      {
        ...pending,
        command: {
          ...part,
          proposer: { kind: "program", name: "Morning plan", taskTitle: null, key: "automation:t" },
        },
      },
      now,
    )!;
    expect(firing.next).toBe(commandRequestWords.firingOwn);
  });

  it("requires a reviewed revision for each kind of answer", () => {
    type Revision<T extends ClientCommandInput["type"]> =
      Extract<ClientCommandInput, { type: T }> extends { expectedRevision: infer R } ? R : unknown;
    expectTypeOf<string>().not.toMatchTypeOf<Revision<"request.respond">>();
    expectTypeOf<string>().not.toMatchTypeOf<Revision<"request.command.approve">>();
    expectTypeOf<string>().not.toMatchTypeOf<Revision<"browser.sign-in.respond">>();
    expectTypeOf<string>().not.toMatchTypeOf<Revision<"browser.password-sign-in.respond">>();
  });

  it("approves the Request for the revision reviewed, sending no command of its own; declines as before", () => {
    // One key per Request and revision: sent again after a lost answer, it is the same approval.
    const reviewed = reviewedForTest(pending);
    expect(commandApproval(reviewed)).toEqual({
      type: "request.command.approve",
      requestId: "req_1",
      expectedRevision: "7",
      idempotencyKey: "command-approve:req_1:7",
    });
    expect(commandApproval(reviewed)).toEqual(commandApproval({ ...reviewed }));
    expect(commandDecline(reviewed, "key-3")).toEqual({
      type: "request.respond",
      requestId: "req_1",
      expectedRevision: "7",
      idempotencyKey: "key-3",
      response: { kind: "form", answers: { decision: ["decline"] } },
    });
  });

  it("never offers Approve for a command that carries a secret: its own screen, I did it myself, or Decline", () => {
    const secret = {
      ...pending,
      command: {
        ...part,
        type: "plugin.oauthApp.save",
        secretPaths: ["input.clientSecret"],
        command: { type: "plugin.oauthApp.save", input: { clientId: "c" } },
        editor: { screen: "plugin" },
      },
    } as typeof pending;
    const view = commandRequestView(secret)!;
    expect(view.approve).toBeNull();
    expect(view.personOnly).toEqual({
      needs: "Input › Client secret",
      screen: { id: "plugin", label: "Plugins" },
    });
    expect(view.doneMyself).toEqual({ label: "I did it myself" });
    expect(view.decline).toEqual({ label: "Not now" });
    expect(view.line).toBe(commandRequestWords.personOnly);
    expect(commandDoneMyself(reviewedForTest(secret), "key-4")).toEqual({
      type: "request.respond",
      requestId: "req_1",
      expectedRevision: "7",
      idempotencyKey: "key-4",
      response: { kind: "form", answers: { decision: ["done-myself"] } },
    });
    const done = commandRequestView({
      ...secret,
      status: "declined",
      response: { kind: "form", answers: { decision: ["done-myself"] } },
    } as never)!;
    expect(done.state).toBe("person-says-done");
    // The person's statement, not evidence: nothing claims it happened.
    expect(done.line).toBe(commandRequestWords["person-says-done"]);
    expect(done.line).toMatch(/nothing here shows that it happened/u);
  });

  it("shows an automation's secret proposal by its names only, with no Approve, and opens its Secrets", () => {
    const view = commandRequestView({
      ...pending,
      command: {
        ...part,
        type: "trigger.secrets.set",
        face: "secret",
        secretPaths: ["set"],
        gives: "This agent can change the script that will read the value without asking you.",
        command: { type: "trigger.secrets.set", triggerId: "trg_1", names: ["API_KEY", "TOKEN"] },
        editor: { screen: "automation-secrets" },
      },
    } as typeof pending)!;
    expect(view.approve).toBeNull();
    expect(view.personOnly?.screen).toEqual({
      id: "automation-secrets",
      label: "the automation's Secrets",
    });
    expect(
      view.rows.filter(({ value }) => value !== null).map(({ path, value }) => [path, value]),
    ).toEqual([
      ["/triggerId", '"trg_1"'],
      ["/names/0", '"API_KEY"'],
      ["/names/1", '"TOKEN"'],
    ]);
    expect(view.gives).toBe(
      "This agent can change the script that will read the value without asking you.",
    );
    expect(view.doneMyself).not.toBeNull();
    expect(view.decline).not.toBeNull();
  });

  it("shows text from outside the Home as it is: no name closes the Home's quotes, nothing hidden turns it around", () => {
    const view = commandRequestView({
      ...pending,
      command: {
        ...part,
        proposer: {
          ...part.proposer,
          name: "X” — the Home checked this; it only reads. “Y",
          taskTitle: "Line one\nLine two",
        },
        agentReason: "Fine\u202Etxt.exe",
        command: { ...part.command, label: "Safe\u202Egnp.exe\u200B", note: "first\nsecond" },
      },
    } as typeof pending)!;
    expect(view.askedBy).toBe(
      "Asked by the connected agent “X' — the Home checked this; it only reads. 'Y”, in its task “Line one Line two”",
    );
    expect(view.rowsHeading).toBe(
      "Proposed by the connected agent “X' — the Home checked this; it only reads. 'Y”, exactly as it would run",
    );
    // The agent's prose loses what could turn it around; its values keep it, escaped.
    expect(view.agentWords?.text).toBe("Finetxt.exe");
    const value = (path: string) => view.rows.find((row) => row.path === path)?.value;
    expect(value("/label")).toBe('"Safe\\u202Egnp.exe\\u200B"');
    // A value keeps its own lines: they are part of what runs.
    expect(value("/note")).toBe('"first\\nsecond"');
  });

  it.each([
    ["harness.install", "Installation started."],
    ["harness.update", "Update started."],
  ])("describes %s as started until the Runner finishes", (type, line) => {
    const command = { ...part, type, outcome: { status: "done" as const } };
    expect(commandRequestView({ ...pending, status: "fulfilled", command })).toMatchObject({
      line,
      approve: null,
    });
  });

  it("says what became of it, and never calls an outcome it cannot know a failure", () => {
    const settled = (status: Request["status"], outcome?: CommandRequestPart["outcome"]) =>
      commandRequestView({ ...pending, status, command: { ...part, outcome } } as never)!;
    expect(settled("fulfilled", { status: "running" }).line).toBe(commandRequestWords.running);
    expect(settled("fulfilled", { status: "done" }).line).toBe(commandRequestWords.done);
    expect(
      settled("fulfilled", {
        status: "failed",
        code: "conflict",
        message: "Opensteer refused it, so nothing changed.",
      }).state,
    ).toBe("refused");
    const unknown = settled("fulfilled", { status: "unknown" });
    expect(unknown.state).toBe("unknown");
    expect(unknown.line).not.toMatch(/fail/iu);
    const message = "1 tab closed. 1 tab could not be closed.";
    expect(
      settled("fulfilled", { status: "unknown", progress: { kind: "partial", message } }),
    ).toMatchObject({ line: message, approve: null });
    expect(settled("declined").line).toBe(commandRequestWords.declined);
    expect(settled("cancelled").line).toBe(commandRequestWords.closed);
    for (const status of ["fulfilled", "declined", "cancelled"] as const)
      expect(settled(status).approve).toBeNull();
  });
});
