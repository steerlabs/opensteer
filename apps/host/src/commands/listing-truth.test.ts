import { describe, expect, it } from "vitest";
import type { AgentGrant, ThreadAccessMode, UserId } from "@opensteer/core";
import { commandHolds, commandRule, commandSubject, type CommandHolder } from "@opensteer/database";
import type { HostApiCommand } from "@opensteer/protocol";
import {
  commandFace,
  commandTable,
  type CommandRow,
  type CommandType,
} from "@opensteer/protocol/command-table";
import { sampleCommand } from "@opensteer/protocol/test-support/command-samples";
import type { AdministrationService } from "../administration/administration-service.js";
import type { AgentCaller } from "../mcp/agent-caller.js";
import { commandListed, directSendRefusal } from "../mcp/command-input.js";
import { commandMark } from "../mcp/handlers/commands.js";
import { agentCommandRegistry } from "./agent-door.js";
import { dispatchCommand, type AgentCommandDoor } from "./dispatch.js";
import { proposedCommand } from "./requests.js";

/** A stand-in door's admission names the subject it admitted, as the real one's does. */
const standInExecution = {
  subject: { kind: "binding", bindingId: "stand-in" },
} as unknown as NonNullable<import("@opensteer/database").CommandAdmission["execution"]>;

const userId = "usr_owner" as UserId;
const types = Object.keys(commandTable) as CommandType[];
const selected: AgentGrant = { scope: "selected", tasks: true, resources: [] };
const everything: AgentGrant = { scope: "everything" };

const run = (accessMode: ThreadAccessMode, grant?: AgentGrant): AgentCaller =>
  ({
    kind: "run",
    key: "run:run_1",
    userId,
    accessMode,
    thread: {},
    claims: {},
    ...(grant
      ? {
          agentConnection: {
            agentConnectionId: "conn_1",
            grant,
            grantRevision: 1,
            consentVersion: 2,
            accessMode,
          },
        }
      : {}),
  }) as unknown as AgentCaller;
const connection = (accessMode: ThreadAccessMode, grant: AgentGrant): AgentCaller =>
  ({
    kind: "connection",
    key: "connection:conn_1",
    userId,
    accessMode,
    connectionId: "conn_1",
    grant,
    grantRevision: 1,
  }) as unknown as AgentCaller;

/** Every kind of agent the Home authenticates, at and below Full access. */
const agents: readonly (readonly [string, AgentCaller])[] = [
  ["your own agent, Full access", run("full-access")],
  ["your own agent, Auto", run("auto")],
  ["your own agent, Approval required", run("approval-required")],
  ["a standing task", { ...run("full-access"), key: "thread:thr_1" } as AgentCaller],
  [
    "a trigger program",
    { ...run("full-access"), kind: "program", key: "trigger:t1" } as AgentCaller,
  ],
  ["a watch program", { ...run("auto"), kind: "program", key: "watch:w1" } as AgentCaller],
  [
    "a connection's open work",
    {
      ...connection("full-access", everything),
      key: "agent:mcn_00000000-0000-4000-8000-000000000001:1",
    } as AgentCaller,
  ],
  ["a Run for a connection with everything", run("full-access", everything)],
  ["a Run for a connection with a selected grant", run("full-access", selected)],
  ["a connection with everything", connection("full-access", everything)],
  ["a connection with everything, Auto", connection("auto", everything)],
  ["a connection with everything, Approval required", connection("approval-required", everything)],
  ["a connection with a selected grant", connection("full-access", selected)],
];
const grantOf = (agent: AgentCaller) =>
  agent.kind === "connection" ? agent.grant : agent.agentConnection?.grant;

function holderFor(agent: AgentCaller): CommandHolder {
  const grant = grantOf(agent);
  return {
    scope: grant?.scope ?? null,
    grant: grant ?? null,
    mode: agent.accessMode,
    execution: {
      ...standInExecution,
      subject: commandSubject(agent.key),
      agentConnection: grant ? { agentConnectionId: "conn_1", grant } : null,
    } as NonNullable<CommandHolder["execution"]>,
  };
}

/** Every family stands in by saying it ran: what is checked here is the door, not the family. */
const ran = async (...args: readonly unknown[]) => {
  const command = args.find(
    (arg): arg is { readonly type: string } =>
      typeof arg === "object" && arg !== null && "type" in arg && "idempotencyKey" in arg,
  );
  return { type: command?.type } as never;
};
const ranFor = <T extends string>(...methods: readonly T[]) =>
  Object.fromEntries(methods.map((method) => [method, ran])) as unknown as Record<T, never>;

/** The agents' own registry, as the Host wires it, with every family a stand-in. */
const registry = agentCommandRegistry({
  administration: ranFor("execute") as unknown as AdministrationService,
  automations: ranFor("execute"),
  ui: ranFor("command"),
  plugins: ranFor("command", "agentCommand") as never,
  tabs: ranFor("command"),
  threads: ranFor(
    "start",
    "create",
    "write",
    "sendMessage",
    "resume",
    "setLimitRecovery",
    "steer",
    "cancel",
    "move",
    "configure",
    "interrupt",
    "stopTask",
  ),
  requests: ranFor("answerRequest"),
  owner: () => async (_userId, command) => ({ type: command.command.type }) as never,
});

/** The door with the rule as admission, for a thing in or outside the caller's own lineage. */
function door(agent: AgentCaller, own: boolean): AgentCommandDoor {
  const grant = grantOf(agent);
  return {
    registry,
    refuseDirect: directSendRefusal,
    scope: async () => holderFor(agent),
    admit: async (_actor, command) => {
      const row = commandTable[command.type as CommandType] as CommandRow;
      const face = commandFace(command as never);
      const rule = commandRule(row, face, {
        connection: grant ? { grant: grant.scope } : null,
        mode: agent.accessMode,
        subject: commandSubject(agent.key),
        reach: true,
        ownWork: own,
        // As admission reaches it: a Home-wide thing reports no lineage (commandReach).
        ...(row.scope === "home" ? {} : { ownLineage: own }),
      });
      return {
        ...rule,
        face,
        execution: holderFor(agent).execution,
      } as never;
    },
    // For connectionless callers, `own = true` stands for narrowing/unchanged and `own = false` for creating/widening.
    pluginBindingWidens: async () => !own,
    propose: async () => ({ status: "pending", requestId: "req_1", existing: false }) as never,
    secretDigestKey: Buffer.alloc(32, 0x33),
  };
}

/** What dispatch did: ran it now, asked the person, or found nothing. */
async function did(agent: AgentCaller, command: HostApiCommand, own: boolean) {
  return dispatchCommand(agent, command, door(agent, own)).then(
    (outcome) => (outcome.status === "done" ? "now" : "ask"),
    (error: { readonly code?: string }) => error.code ?? "error",
  );
}

describe("the listing tells the truth about dispatch (ruling 2)", () => {
  it("matches admission over every face, including commands without a valid generated sample", () => {
    const wrong: string[] = [];
    for (const [name, agent] of agents) {
      const holder = holderFor(agent);
      for (const type of types) {
        const row = commandTable[type] as CommandRow;
        const marks = new Set<string>();
        for (const face of row.faces.keys()) {
          for (const own of [true, false]) {
            const decision = commandRule(row, face, {
              subject: commandSubject(agent.key),
              mode: agent.accessMode,
              connection: holder.scope ? { grant: holder.scope } : null,
              ownWork: own,
              reach: true,
              ...(row.scope === "home" ? {} : { ownLineage: own }),
            });
            if (decision.answer === "not_found") continue;
            marks.add(decision.answer);
            if (
              !holder.scope &&
              (type === "plugins.connection.set" || type === "plugins.publish") &&
              row.faces[face]?.class !== "narrow"
            )
              marks.add("ask");
          }
        }
        const expected = !marks.size
          ? undefined
          : row.personProposal
            ? "person action"
            : marks.size === 2
              ? "now or ask"
              : [...marks][0];
        const answersOnly =
          row.faces.every((_, index) => row.answersAsk?.faces.includes(index)) ||
          (agent.kind === "connection" && type === "request.respond");
        const dedicated = holder.scope === "selected" && type === "thread.start";
        const listed =
          type !== "browser.pool.restart" &&
          commandHolds(type, holder) &&
          !dedicated &&
          !answersOnly;
        if (
          commandMark(type, holder)?.answer !== expected ||
          commandListed(type, holder, agent.kind) !== listed ||
          (listed && !expected)
        )
          wrong.push(name + " " + type);
      }
    }
    expect(wrong).toEqual([]);
  });

  it("marks every command, for every kind of caller, as dispatch then answers it", async () => {
    const wrong: string[] = [];
    for (const type of types) {
      const sample = sampleCommand(type);
      if (!sample.valid) continue;
      // All callers send the same proposal, without fields only a person can supply.
      const command = {
        ...proposedCommand(commandTable[type] as CommandRow, sample.command),
        idempotencyKey: "k",
      } as unknown as HostApiCommand;
      const face = commandFace(command as never);
      for (const [name, agent] of agents) {
        const holder = holderFor(agent);
        const direct =
          type !== "browser.pool.restart" &&
          commandHolds(type, holder) &&
          !(holder.scope === "selected" && type === "thread.start");
        const outcomes = new Set([
          await did(agent, command, true),
          await did(agent, command, false),
        ]);
        if (!direct) {
          if (!outcomes.has("forbidden") || outcomes.size !== 1)
            wrong.push(`${name} ${type}: direct send refused, dispatch ${[...outcomes]}`);
          continue;
        }
        // The mark for the face this command is on (all faces where only the store can tell).
        const answer = commandMark(type, holder, face)!.answer;
        const marked = new Set(
          answer === "now or ask"
            ? ["now", "ask"]
            : answer === "person action"
              ? ["ask"]
              : [answer],
        );
        const listed = [...marked].sort().join("|");
        const done = [...outcomes].sort().join("|");
        // Where only the store can tell the face, dispatch takes the strictest: one of the marks.
        const agrees =
          face === undefined ? [...outcomes].every((o) => marked.has(o)) : listed === done;
        if (!agrees) wrong.push(`${name} ${type}: listed ${listed}, dispatch ${done}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it("asks only by the rule: nothing the rule runs now waits for an agent handler", () => {
    // A connected agent with everything at Full access. Every command the rule may run now has a
    // handler that takes the agent (the step column is gone); what still asks is the rule's own
    // ask (secrets, account sign-in, identity, raising a mode, answering a Request) or commands
    // that require human approval.
    const holder = holderFor(connection("full-access", everything));
    const mark = (type: CommandType) => commandMark(type, holder)!.answer;
    const listed = types.filter((type) => commandListed(type, holder, "connection"));
    const waiting = listed.filter(
      (type) => mark(type).startsWith("now") && registry[type].accepts !== "any",
    );
    const byRule = listed.filter((type) => mark(type) !== "now");
    expect(waiting).toEqual([]);
    expect(mark("plugins.hosted.exec")).toBe("now or ask");
    expect(mark("plugins.hosted.inspect")).toBe("now or ask");
    expect(mark("device.exit.enable")).toBe("ask");
    expect(mark("browser.exit.set")).toBe("ask");
    expect({ waiting: waiting.length, byRule: byRule.length }).toMatchSnapshot();
  });

  it("lists human approvals as asks, except when the person must pair an iPhone", () => {
    for (const type of types) {
      const row = commandTable[type] as CommandRow;
      if (!row.requiresHumanApproval) continue;
      for (const scope of [null, "everything", "selected"] as const) {
        for (const mode of ["approval-required", "auto", "full-access"] as const) {
          for (const face of [undefined, ...row.faces.keys()]) {
            const holder = holderFor(
              scope ? connection(mode, scope === "everything" ? everything : selected) : run(mode),
            );
            if (!commandHolds(type, holder)) continue;
            expect(commandMark(type, holder, face)?.answer, type).toBe(
              type === "iphone.screen.attach" ? "person action" : "ask",
            );
          }
        }
      }
    }
  });

  it("marks plugins.publish and plugins.connection.set accurately for connected and connectionless callers", () => {
    for (const type of ["plugins.publish", "plugins.connection.set"] as const) {
      // Connectionless caller: can narrow/remove or publish without a connection, while giving or
      // widening a plugin's connection asks the person.
      expect(commandMark(type, { scope: null, mode: "full-access" })?.answer).toBe("now or ask");
      expect(commandMark(type, { scope: null, mode: "auto" })?.answer).toBe("ask");
      // Connected agent: delegates within its own grant on its own plugins.
      expect(commandMark(type, { scope: "everything", mode: "full-access" })?.answer).toBe(
        "now or ask",
      );
      expect(commandMark(type, { scope: "selected", mode: "full-access" })?.answer).toBe(
        "now or ask",
      );
      expect(commandMark(type, { scope: "everything", mode: "auto" })?.answer).toBe("ask");
    }
    // Removing a binding (`face = 0`, `connection: null`) runs now for both caller kinds at Full access,
    // while setting a binding (`face = 1`) is "now or ask" (narrowing runs; creating/widening asks).
    expect(
      commandMark("plugins.connection.set", { scope: null, mode: "full-access" }, 0)?.answer,
    ).toBe("now");
    expect(
      commandMark("plugins.connection.set", { scope: null, mode: "full-access" }, 1)?.answer,
    ).toBe("now or ask");
    expect(
      commandMark("plugins.connection.set", { scope: "everything", mode: "full-access" }, 0)
        ?.answer,
    ).toBe("now");
    expect(
      commandMark("connection.update", { scope: "everything", mode: "full-access" })?.answer,
    ).toBe("ask");
    expect(
      commandMark("plugins.access.set", { scope: "everything", mode: "full-access" })?.answer,
    ).toBe("ask");
  });
});
