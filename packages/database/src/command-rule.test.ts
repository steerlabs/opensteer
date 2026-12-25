import { describe, expect, it } from "vitest";
import {
  isAllowedConnectionPageUrl,
  isExtensionUrl,
  normalizePageOpenUrl,
  ThreadAccessModeSchema,
  type ThreadAccessMode,
} from "@opensteer/core";
import {
  commandFace,
  commandTable,
  type CommandRow,
  type CommandType,
} from "@opensteer/protocol/command-table";
import expected from "../../protocol/src/command-table.rows.json" with { type: "json" };
import {
  admitCommand,
  commandHeld,
  commandRule,
  connectionDirectoryScope,
  executionMayManageExtensions,
  type AuthoritySubject,
  type CommandAnswer,
  type CommandRuleCaller,
  type ExecutionAuthority,
} from "./resource-access.js";

it("requires a person lineage or a connection to read the Agents directory", () => {
  expect(connectionDirectoryScope({ actor: "person", agentConnection: null })).toBe("all");
  expect(connectionDirectoryScope({ actor: "native", agentConnection: null })).toBe("all");
  expect(connectionDirectoryScope({ actor: "agent", agentConnection: null })).toBe("none");
  expect(connectionDirectoryScope(undefined)).toBe("none");
});

type Column = "a" | "b" | "c" | "d";
interface ExpectedRow {
  readonly type: string;
  readonly faces: readonly {
    /** `b:auto` where Auto answers otherwise than the other modes below Full access. */
    readonly answers: Readonly<Record<Column, CommandAnswer>> & {
      readonly "b:auto"?: CommandAnswer;
    };
  }[];
}
const rows = expected.rows as readonly ExpectedRow[];
const belowFullAccess = ThreadAccessModeSchema.options.filter(
  (mode): mode is Exclude<ThreadAccessMode, "full-access"> => mode !== "full-access",
);

const run: AuthoritySubject = { kind: "binding", bindingId: "run:r1" };
const connected: AuthoritySubject = { kind: "connection", agentConnectionId: "c1" };

/** The four callers of the data file; each covers the resource the command governs, as its own. */
const callers: Readonly<Record<Column, (mode?: ThreadAccessMode) => CommandRuleCaller>> = {
  a: () => ({ connection: null, mode: "full-access", subject: run, reach: true, ownWork: true }),
  b: (mode = "auto") => ({ connection: null, mode, subject: run, reach: true, ownWork: true }),
  c: (mode = "full-access") => ({
    connection: { grant: "everything" },
    subject: connected,
    mode,
    reach: true,
    ownWork: true,
    ownLineage: true,
  }),
  d: (mode = "full-access") => ({
    connection: { grant: "selected" },
    subject: connected,
    mode,
    reach: true,
    ownWork: true,
    ownLineage: true,
  }),
};
const row = (type: string) => commandTable[type as CommandType] as CommandRow;
const answer = (type: string, face: number, caller: CommandRuleCaller) =>
  commandRule(row(type), face, caller).answer;

describe("the interface commands act as the person on the Home", () => {
  const binding = (bindingId: string): AuthoritySubject => ({ kind: "binding", bindingId });
  const delegated: AuthoritySubject = {
    kind: "connection",
    agentConnectionId: "c1",
    delegated: true,
  };
  type Case = readonly [
    label: string,
    connection: CommandRuleCaller["connection"],
    subject: AuthoritySubject | undefined,
    mode: ThreadAccessMode,
    want: CommandAnswer,
  ];
  const cases: readonly Case[] = [
    ["Full-access Run", null, run, "full-access", "now"],
    ["Auto Run", null, run, "auto", "ask"],
    ["Supervised Run", null, run, "approval-required", "ask"],
    [
      "everything connection in Full access",
      { grant: "everything" },
      connected,
      "full-access",
      "now",
    ],
    ["everything connection in Auto", { grant: "everything" }, connected, "auto", "ask"],
    [
      "everything connection, Supervised",
      { grant: "everything" },
      connected,
      "approval-required",
      "ask",
    ],
    [
      "everything connection's direct work",
      { grant: "everything" },
      binding("agent:mcn_00000000-0000-4000-8000-000000000001:1"),
      "full-access",
      "now",
    ],
    ["everything connection's Run", { grant: "everything" }, run, "full-access", "now"],
    ["everything connection's delegated work", { grant: "everything" }, delegated, "auto", "ask"],
    ["selected connection", { grant: "selected" }, connected, "full-access", "not_found"],
    ["selected connection's Run", { grant: "selected" }, run, "full-access", "not_found"],
    ["selected delegated work", { grant: "selected" }, delegated, "full-access", "not_found"],
    // A chat holds what its effective grant holds: one anyone may speak in is a selected grant.
    ["chat on an everything grant", { grant: "everything" }, connected, "full-access", "now"],
    ["chat anyone may speak in", { grant: "selected" }, connected, "full-access", "not_found"],
    ["automation", null, binding("trigger:t1"), "full-access", "not_found"],
    ["watch", null, binding("watch:w1"), "full-access", "not_found"],
    ["re-admitted standing task", null, binding("thread:t1"), "full-access", "ask"],
    ["unknown binding", null, binding("other:x"), "full-access", "not_found"],
    ["binding with no kind", null, binding("run"), "full-access", "not_found"],
    ["no subject", null, undefined, "full-access", "not_found"],
  ];

  it("allows exactly the publishers to propose a switch in every mode, never to execute it", () => {
    for (const [label, connection, subject, , publication] of cases) {
      for (const mode of ThreadAccessModeSchema.options) {
        const caller = { connection, subject, mode, reach: true, ownWork: true };
        const publish = commandRule(row("ui.publish"), 0, caller);
        const review = commandRule(row("ui.activate"), 0, caller);
        expect(publish.answer !== "not_found", label).toBe(publication !== "not_found");
        expect(review, label).toEqual(
          publish.answer === "not_found" ? publish : { answer: "ask", reason: "approval" },
        );
      }
    }
  });

  it("preserves the six other personal actions' grant, program and reach boundaries", () => {
    const actions = [
      "harness.authentication.begin",
      "iphone.screen.attach",
      "browser.source.pair",
      "channel.me.link",
      "plugins.account.link",
      "plugins.webhook.setup.complete",
    ];
    expect(
      Object.keys(commandTable)
        .filter((type) => row(type).personProposal)
        .sort(),
    ).toEqual(["ui.activate", ...actions].sort());
    for (const type of actions) {
      for (const mode of ThreadAccessModeSchema.options) {
        for (const [label, connection, subject] of cases) {
          const caller = { connection, subject, mode, reach: true, ownWork: true };
          const eligible =
            !connection ||
            (type !== "channel.me.link" &&
              (connection.grant === "everything" || type.startsWith("plugins.")));
          const result = commandRule(row(type), 0, caller);
          expect(result.answer, type + " " + label).toBe(eligible ? "ask" : "not_found");
          if (eligible) expect(result.reason).toBe("approval");
          if (row(type).scope !== "home")
            expect(commandRule(row(type), 0, { ...caller, reach: false })).toEqual({
              answer: "not_found",
            });
        }
      }
    }
  });

  it("classifies only restrictions known before looking up a target", () => {
    for (const [type, caller, unavailable] of [
      ["thread.visit", callers.a(), "person-only"],
      ["ui.activate", callers.d(), "selected-grant"],
      ["channel.me.link", callers.c(), "other-connection"],
      ["ui.publish", { ...callers.a(), subject: binding("trigger:t1") }, "caller-kind"],
    ] as const) {
      expect(commandRule(row(type), 0, caller)).toEqual({ answer: "not_found", unavailable });
    }
  });

  for (const type of ["ui.publish", "ui.activate"] as const) {
    it(`${type}: the person is admitted now`, async () => {
      const command = (
        type === "ui.publish"
          ? { type, platform: "web", path: "ui/dist" }
          : { type, platform: "web", buildId: null }
      ) as Parameters<typeof admitCommand>[1]["command"];
      // The person is admitted by the session and reads nothing.
      const admission = await admitCommand(undefined as never, {
        ownerUserId: "u1" as never,
        subject: { kind: "person" },
        command,
      });
      expect(admission.answer).toBe("now");
    });

    it.each(cases)(`${type}: %s`, (_label, connection, subject, mode, publication) => {
      const want =
        type === "ui.publish"
          ? publication
          : type === "ui.activate" && publication !== "not_found"
            ? "ask"
            : "not_found";
      const caller = { connection, mode, subject, reach: true, ownWork: true };
      expect(commandRule(row(type), 0, caller).answer).toBe(want);
      expect(commandRule(row(type), undefined, caller).answer).toBe(want);
      // What the listing shows is what admission would let through or ask about.
      expect(commandHeld(row(type), caller)).toBe(want !== "not_found");
    });
  }
});

describe("the command rule, generated from the table", () => {
  it("answers what the data file says for every type, face and caller", () => {
    const mismatches: string[] = [];
    for (const expectedRow of rows)
      expectedRow.faces.forEach((face, index) => {
        for (const column of ["a", "b", "c", "d"] as const) {
          const modes = column === "b" ? belowFullAccess : [undefined];
          for (const mode of modes) {
            const got = answer(expectedRow.type, index, callers[column](mode));
            const want =
              column === "b" && mode === "auto"
                ? (face.answers["b:auto"] ?? face.answers.b)
                : face.answers[column];
            if (got !== want)
              mismatches.push(
                `${expectedRow.type} face ${index} (${column}${mode ? ` ${mode}` : ""}): ${got}, expected ${want}`,
              );
          }
        }
      });
    expect(mismatches).toEqual([]);
  });

  it("asks a connection below Full access for every effect outside its own task work", () => {
    // Derived from the data file alone: (c) below Full access is (c), except that a `now` stays
    // `now` only where your own agent below Full access also gets `now` (its own task work). The
    // organization's ceiling lowers the same mode, so it is the same case.
    for (const expectedRow of rows)
      expectedRow.faces.forEach((face, index) => {
        for (const mode of belowFullAccess) {
          for (const column of ["c", "d"] as const) {
            const full = face.answers[column];
            const own =
              mode === "auto" ? (face.answers["b:auto"] ?? face.answers.b) : face.answers.b;
            const want = full === "now" && own !== "now" ? "ask" : full;
            expect(
              answer(expectedRow.type, index, callers[column](mode)),
              `${expectedRow.type} face ${index} (${column} ${mode})`,
            ).toBe(want);
          }
        }
      });
  });

  it("reads anything outside the caller's reach exactly like something that does not exist", () => {
    // Outside a grant, outside a lineage, another principal's, or not there at all: one answer,
    // for connections and for your own agents alike. Only a Home-wide thing (decided by the grant)
    // and a new one (nothing exists yet to be outside of) have no reach to miss.
    for (const type of Object.keys(commandTable)) {
      const table = row(type);
      table.faces.forEach((_, index) => {
        for (const connection of [
          null,
          { grant: "everything" as const },
          { grant: "selected" as const },
        ]) {
          for (const mode of ["full-access", "auto"] as const) {
            const outside = answer(type, index, { connection, mode, reach: false, ownWork: true });
            const label = `${type} face ${index} (${connection?.grant ?? "own"} ${mode})`;
            if (table.scope === "home")
              expect(outside, label).toBe(
                answer(type, index, { connection, mode, reach: true, ownWork: true }),
              );
            else
              expect(
                commandRule(table, index, { connection, mode, reach: false, ownWork: true }),
                label,
              ).toEqual({ answer: "not_found" });
          }
        }
      });
    }
  });

  it("never shows a connected agent another connection, `everything` included", () => {
    for (const [type, table] of Object.entries(commandTable)) {
      if (table.scope !== "connection" && table.scope !== "other-connection") continue;
      table.faces.forEach((_, index) => {
        for (const grant of ["everything", "selected"] as const) {
          const caller = { connection: { grant }, mode: "full-access" as const, ownWork: true };
          expect(answer(type, index, { ...caller, reach: false }), `${type} (${grant})`).toBe(
            "not_found",
          );
          if (table.scope === "other-connection")
            expect(answer(type, index, { ...caller, reach: true }), `${type} (${grant})`).toBe(
              "not_found",
            );
        }
      });
    }
  });

  it("never shows a connected agent a chat account or a chat: they are other connections (X13)", () => {
    for (const [type, table] of Object.entries(commandTable)) {
      if (table.family !== "chats") continue;
      table.faces.forEach((_, index) => {
        for (const grant of ["everything", "selected"] as const)
          expect(
            answer(type, index, {
              connection: { grant },
              mode: "full-access",
              reach: true,
              ownWork: true,
            }),
            `${type} face ${index} (${grant})`,
          ).toBe("not_found");
      });
    }
  });

  it("asks a connection before an effect that goes on outside its own lineage (X11)", () => {
    const outside = (grant: "everything" | "selected") => ({
      connection: { grant },
      mode: "full-access" as const,
      reach: true,
      ownWork: true,
      ownLineage: false,
    });
    const at = (command: Record<string, unknown>, caller: CommandRuleCaller) =>
      commandRule(row(command.type as string), commandFace(command as never), caller);
    const script = { interpreter: null, text: "console.log(1)" };
    for (const grant of ["everything", "selected"] as const) {
      // What another lineage's automation will run, or a run of it now, is recorded as that
      // lineage's: Disconnect would not reach it.
      for (const command of [
        { type: "trigger.update", triggerId: "trg_1", input: { script } },
        {
          type: "trigger.update",
          triggerId: "trg_1",
          input: {
            source: {
              kind: "schedule",
              schedule: { kind: "cron", expression: "0 9 * * *", timezone: "UTC" },
            },
          },
        },
        { type: "trigger.run", triggerId: "trg_1" },
      ])
        expect(at(command, outside(grant)), `${command.type} ${grant}`).toEqual({
          answer: "ask",
          reason: "lineage",
        });
      // Renaming, pausing, archiving and cancelling leave nothing running in anyone's name.
      for (const command of [
        { type: "trigger.update", triggerId: "trg_1", input: { name: "Renamed" } },
        { type: "trigger.status.set", triggerId: "trg_1", status: "paused" },
        { type: "trigger.status.set", triggerId: "trg_1", status: "archived" },
        { type: "trigger.cancel", triggerId: "trg_1" },
      ])
        expect(at(command, outside(grant)).answer, `${command.type} ${grant}`).toBe("now");
      // In its own lineage, as approved.
      expect(
        at({ type: "trigger.run", triggerId: "trg_1" }, { ...outside(grant), ownLineage: true })
          .answer,
      ).toBe("now");
    }
  });

  it("lets an agent recheck a stop or end leftover work only within its task authority", () => {
    for (const type of ["thread.stop.recheck", "thread.backgroundWork.stop"]) {
      for (const grant of ["everything", "selected"] as const) {
        const own = {
          connection: { grant },
          mode: "auto",
          reach: true,
          ownWork: true,
          ownLineage: true,
        } as const;
        expect(commandRule(row(type), 0, own)).toEqual({ answer: "now" });
        expect(commandRule(row(type), 0, { ...own, reach: false })).toEqual({
          answer: "not_found",
        });
        expect(
          commandRule(row(type), 0, { ...own, ownLineage: false, mode: "full-access" }),
        ).toEqual({ answer: "ask", reason: "lineage" });
        expect(commandRule(row(type), 0, { ...own, ownWork: false })).toEqual({
          answer: "ask",
          reason: "mode",
        });
      }
    }
  });

  it("asks a connection before anything that runs on where its lineage is not proven its own (X11)", () => {
    const at = (command: Record<string, unknown>, ownLineage: boolean | undefined) =>
      commandRule(row(command.type as string), commandFace(command as never), {
        connection: { grant: "everything" },
        mode: "full-access",
        reach: true,
        ownWork: true,
        ...(ownLineage === undefined ? {} : { ownLineage }),
      }).answer;
    const script = { interpreter: null, text: "console.log('x')" };
    for (const command of [
      { type: "trigger.reschedule", triggerId: "trg_1", nextFireAt: "2040-01-02T08:30:00.000Z" },
      { type: "trigger.status.set", triggerId: "trg_1", status: "active" },
      { type: "trigger.create", input: { anchorThreadId: "thr_1", name: "n", script } },
      { type: "thread.inputQueue.resume", threadId: "thr_1" },
      { type: "thread.input.steer", threadId: "thr_1", messageId: "msg_1" },
      { type: "thread.execution.update", threadId: "thr_1" },
      { type: "request.respond", requestId: "req_1", response: { kind: "external" } },
      { type: "browser.session.start", input: { threadId: "thr_1" } },
      { type: "plugins.server.start", pluginId: "p" },
      { type: "plugins.install", source: { kind: "mcp" } },
      { type: "plugins.version.activate", pluginId: "p", version: 1 },
      { type: "plugins.workflow.start", pluginId: "p" },
    ]) {
      for (const lineage of [false, undefined])
        expect(at(command, lineage), `${command.type} ${lineage}`).toBe("ask");
      expect(at(command, true), command.type).not.toBe("not_found");
    }
  });

  it("lets a connection remove something for good only at Full access (the lead's C2 line)", () => {
    for (const type of [
      "browser.profile.delete",
      "browser.history.clear",
      "browser.history.remove",
      "browser.site.remove",
    ]) {
      const at = (grant: "everything" | "selected", mode: ThreadAccessMode) =>
        answer(type, 0, {
          connection: { grant },
          mode,
          reach: true,
          ownWork: true,
          ownLineage: true,
        });
      expect(at("everything", "full-access"), type).toBe("now");
      for (const mode of belowFullAccess)
        expect(at("everything", mode), `${type} ${mode}`).toBe("ask");
      for (const mode of ThreadAccessModeSchema.options)
        expect(at("selected", mode), `${type} selected ${mode}`).not.toBe("now");
    }
  });

  it("lets a connection change and run an automation in its own lineage as the rule says (X11 pin)", () => {
    const own = (mode: ThreadAccessMode) => ({
      connection: { grant: "everything" as const },
      mode,
      reach: true,
      ownWork: true,
      ownLineage: true,
    });
    const script = { interpreter: null, text: "console.log('x')" };
    for (const command of [
      { type: "trigger.create", input: { anchorThreadId: "thr_1", name: "n", script } },
      { type: "trigger.update", triggerId: "trg_1", input: { script } },
      { type: "trigger.run", triggerId: "trg_1" },
    ]) {
      const at = (mode: ThreadAccessMode) =>
        commandRule(row(command.type), commandFace(command as never), own(mode)).answer;
      expect(at("full-access"), command.type).toBe("now");
      // Below Full access these need Full access today (D1), so they ask.
      for (const mode of belowFullAccess) expect(at(mode), `${command.type} ${mode}`).toBe("ask");
    }
  });

  it("asks before opening a tab below the read-write ceiling, as today's tab_open refuses (X12)", () => {
    for (const type of ["tab.open"]) {
      const at = (mode: ThreadAccessMode) =>
        answer(type, 0, { connection: null, mode, reach: true, ownWork: true });
      expect(at("full-access"), type).toBe("now");
      expect(at("auto"), type).toBe("now");
      expect(at("approval-required"), type).toBe("ask");
      expect(at("auto-accept-edits"), type).toBe("ask");
    }
  });

  it("lets an agent open a tab from Auto up and asks below it, and close one in any mode", () => {
    // Opening a page reaches the web: the mode's read-write ceiling, for every agent alike.
    for (const connection of [{ grant: "everything" } as const, null]) {
      const at = (mode: ThreadAccessMode) =>
        answer("tab.open", 0, {
          connection,
          mode,
          reach: true,
          ownWork: true,
          ownLineage: true,
        });
      expect(at("full-access")).toBe("now");
      expect(at("auto")).toBe("now");
      expect(at("auto-accept-edits")).toBe("ask");
      expect(at("approval-required")).toBe("ask");
    }
    // Closing only narrows: a connection closes a tab it reaches in any mode, as your own agent.
    for (const mode of ThreadAccessModeSchema.options)
      expect(
        answer("tab.close", 0, {
          connection: { grant: "everything" },
          mode,
          reach: true,
          ownWork: true,
          ownLineage: true,
        }),
        mode,
      ).toBe("now");
    // Your own agent closes a tab as today's tab_close lets it, in any mode (D0a recording).
    expect(
      answer("tab.close", 0, {
        connection: null,
        mode: "approval-required",
        reach: true,
        ownWork: true,
      }),
    ).toBe("now");
  });

  it("asks your own agent below Full access about a task above its mode", () => {
    // In reach (the person's own task) but not its own work: a higher mode than it holds.
    for (const [type, table] of Object.entries(commandTable)) {
      if (table.scope !== "task") continue;
      table.faces.forEach((face, index) => {
        for (const mode of belowFullAccess) {
          const got = answer(type, index, { connection: null, mode, reach: true, ownWork: false });
          expect(got, `${type} ${mode}`).toBe(face.class === "person-view" ? "not_found" : "ask");
        }
      });
    }
  });

  it("admits schedule enablement in the enabler's lineage and mode", () => {
    const command = {
      type: "plugins.schedule.configure",
      pluginId: "plugin",
      schedule: "tick",
      enabled: true,
      idempotencyKey: "k",
    } as const;
    const enable = commandFace(command);
    expect(enable).toBe(0);
    expect(commandFace({ ...command, enabled: false })).toBe(1);
    const rule = (caller: CommandRuleCaller) =>
      commandRule(row("plugins.schedule.configure"), enable, caller).answer;
    expect(rule(callers.a())).toBe("now");
    expect(rule(callers.c())).toBe("now");
    expect(rule(callers.d())).toBe("now");
    for (const mode of belowFullAccess) expect(rule(callers.b(mode)), mode).toBe("ask");
    for (const mode of belowFullAccess) {
      expect(rule(callers.c(mode)), `everything ${mode}`).toBe("ask");
      expect(rule(callers.d(mode)), `selected ${mode}`).toBe("ask");
    }
    expect(rule({ ...callers.c(), ownLineage: false })).toBe("ask");
  });

  it("holds a face only the store can tell to the strictest of its faces", () => {
    const own = callers.a();
    expect(commandRule(row("execution.preferences.remember"), undefined, own).answer).toBe("ask");
    expect(commandRule(row("execution.preferences.remember"), 1, own)).toEqual({
      answer: "ask",
      reason: "approval",
    });
    expect(commandRule(row("connection.update"), undefined, callers.c()).answer).toBe("ask");
  });
});

describe("a command whose effect a store cannot admit, for an agent (AD3)", () => {
  it("never runs the owner's name change for an agent: every caller, every mode, asks or finds nothing", () => {
    // `viewer.name.update` goes through `ownerProfile.update`, which takes no identity: so no agent
    // may reach it as `now`. An approval runs it as the person, on the person's session.
    for (const column of ["a", "b", "c", "d"] as const)
      for (const mode of ThreadAccessModeSchema.options)
        expect(
          answer("viewer.name.update", 0, callers[column](mode)),
          `${column} ${mode}`,
        ).not.toBe("now");
  });
});

describe("executionMayManageExtensions (Rule 1 / 2b)", () => {
  const baseExecution = (
    overrides: Partial<Pick<ExecutionAuthority, "actor" | "agentConnection" | "mode">> = {},
  ): Pick<ExecutionAuthority, "actor" | "agentConnection" | "mode"> => ({
    actor: "native",
    mode: "full-access",
    agentConnection: null,
    ...overrides,
  });

  it("allows only a native Full access execution with personal context on the person's own lineage", () => {
    expect(executionMayManageExtensions(baseExecution())).toBe(true);
    for (const mode of belowFullAccess) {
      expect(executionMayManageExtensions(baseExecution({ mode })), mode).toBe(false);
    }
    expect(executionMayManageExtensions(baseExecution({ actor: "agent" }))).toBe(false);
    expect(executionMayManageExtensions(baseExecution({ actor: "person" }))).toBe(false);
    expect(
      executionMayManageExtensions(
        baseExecution({
          agentConnection: {
            agentConnectionId: "acn_00000000-0000-0000-0000-000000000001" as never,
            grant: { scope: "everything" },
            grantRevision: 1,
            consentVersion: 1,
            accessMode: "full-access",
            bridgeSenders: null,
          },
        }),
      ),
    ).toBe(false);
  });
});

describe("connection page-open URL protocol checks (M4)", () => {
  const id = "abcdefghijklmnopabcdefghijklmnop";

  it("uses WHATWG URL parsing so tabs, newlines, control chars, mixed case, and view-source cannot bypass scheme guards", () => {
    for (const blocked of [
      `chrome-extension://${id}/options.html`,
      `chrome-ex\ttension://${id}/options.html`,
      `chrome-ex\ntension://${id}/options.html`,
      `\u0001chrome-extension://${id}/options.html`,
      `  ChRoMe-ExTeNsIoN://${id}/options.html`,
      `view-source:chrome-extension://${id}/options.html`,
      `view-source:chrome-ex\ttension://${id}/options.html`,
      `blob:chrome-extension://${id}/0b1c`,
      `filesystem:chrome-extension://${id}/temporary/x`,
    ]) {
      expect(isExtensionUrl(blocked), blocked).toBe(true);
      expect(isAllowedConnectionPageUrl(blocked), blocked).toBe(false);
    }
    for (const otherBlocked of [
      "view-source:https://example.test/",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "https://user:pass@example.test/",
    ]) {
      expect(isAllowedConnectionPageUrl(otherBlocked), otherBlocked).toBe(false);
    }
    expect(isAllowedConnectionPageUrl("about:blank")).toBe(true);
    expect(isAllowedConnectionPageUrl("https://example.test/path")).toBe(true);
    expect(isAllowedConnectionPageUrl("http://127.0.0.1:8080/")).toBe(true);
    expect(normalizePageOpenUrl("about:blank")).toBe("about:blank");
    expect(normalizePageOpenUrl("  ht\ttps://example.test/path ")).toBe(
      "https://example.test/path",
    );
  });
});
