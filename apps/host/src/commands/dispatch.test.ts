import { createHmac } from "node:crypto";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  createId,
  type AgentGrant,
  type AuthenticatedSession,
  OpensteerError,
  type ThreadAccessMode,
  type UserId,
} from "@opensteer/core";
import { commandHolds, commandRule } from "@opensteer/database";
import type { HostApiCommand, HostApiServerContext } from "@opensteer/protocol";
import {
  commandFace,
  commandRow,
  commandTable,
  presenceStopsAgent,
  type CommandRow,
  type CommandType,
} from "@opensteer/protocol/command-table";
import type { AgentCaller } from "../mcp/agent-caller.js";
import { personActor, type PersonActor } from "./actor.js";
import { OperationOutcomeUnknown } from "../agent-work/agent-work-service.js";
import { dispatchCommand, requirePresence, type AgentCommandOutcome } from "./dispatch.js";
import type { CommandRegistry, PersonCommandHandler } from "./registry.js";
import type { PresenceAction, PresenceCheck } from "./presence.js";
import { sampleCommand } from "@opensteer/protocol/test-support/command-samples";
import { proposedCommand } from "./requests.js";

/** A stand-in door's admission names the subject it admitted, as the real one's does. */
const standInExecution = {
  subject: { kind: "binding", bindingId: "stand-in" },
} as unknown as NonNullable<import("@opensteer/database").CommandAdmission["execution"]>;

const userId = "usr_owner" as UserId;
const session = { id: "ses_1", user: { id: userId } } as unknown as AuthenticatedSession;
const context = { session } as unknown as HostApiServerContext;
const secretDigestKey = Buffer.alloc(32, 0x33);
const types = Object.keys(commandTable) as CommandType[];

/** A command of each type its own schema accepts, where its JSON Schema can say how. */
function sample(type: CommandType): HostApiCommand {
  // What an agent sends: never a value only the person types.
  return {
    ...proposedCommand(commandTable[type] as CommandRow, sampleCommand(type).command),
    idempotencyKey: "k",
  } as unknown as HostApiCommand;
}
const parses = (type: CommandType) => sampleCommand(type).valid;

/** Whether the door holds a type for this agent, from its grant: the listing's own answer. */
const holds = (agent: AgentCaller, type: CommandType) => {
  const grant = agent.kind === "connection" ? agent.grant : agent.agentConnection?.grant;
  return commandHolds(type, {
    scope: grant?.scope ?? null,
    grant: grant ?? null,
    mode: agent.accessMode,
  });
};

/** The grant as the Home has it now: in these doors, the one the caller signed in with. */
const signedIn = async (agent: AgentCaller) => {
  const grant = agent.kind === "connection" ? agent.grant : agent.agentConnection?.grant;
  return { scope: grant?.scope ?? null, grant: grant ?? null, mode: agent.accessMode };
};

function spyRegistry() {
  const calls: CommandType[] = [];
  const registry = Object.fromEntries(
    types.map((type) => [
      type,
      {
        accepts: "person",
        run: vi.fn(async () => {
          calls.push(type);
          return { type } as never;
        }),
      },
    ]),
  ) as unknown as CommandRegistry;
  return { registry, calls };
}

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
const selected: AgentGrant = { scope: "selected", tasks: true, resources: [] };
const everything: AgentGrant = { scope: "everything" };

/** Every kind of agent the Home authenticates, at and below Full access. */
const agents: readonly (readonly [string, AgentCaller])[] = [
  ["your own agent, Full access", run("full-access")],
  ["your own agent, Auto", run("auto")],
  ["your own agent, Approval required", run("approval-required")],
  ["a program", { ...run("full-access"), kind: "program", anchor: {}, program: {} } as never],
  ["a Run for a connection with everything", run("full-access", everything)],
  ["a Run for a connection with a selected grant", run("full-access", selected)],
  ["a connection with everything", connection("full-access", everything)],
  ["a connection with everything, Auto", connection("auto", everything)],
  ["a connection with a selected grant", connection("full-access", selected)],
];

/** A copy of the command with a value at a dotted path, as an agent might send it. */
function withPath(command: HostApiCommand, path: string, given: unknown): HostApiCommand {
  // A secret of the shape its schema reads: text, or a set of named values.
  const value = /(?:^|\.)(?:secrets|credentials|fields|set)$/u.test(path)
    ? { TOKEN: String(given) }
    : given;
  const copy = structuredClone(command) as Record<string, unknown>;
  const keys = path.split(".");
  let at = copy;
  for (const key of keys.slice(0, -1)) {
    at[key] = typeof at[key] === "object" && at[key] !== null ? at[key] : {};
    at = at[key] as Record<string, unknown>;
  }
  at[keys.at(-1)!] = value;
  return copy as HostApiCommand;
}

/** A value its schema accepts at that path, as a person would type it. */
function validSecret(type: CommandType, path: string): unknown {
  let at: unknown = sampleCommand(type).command;
  for (const key of path.split(".")) at = (at as Record<string, unknown> | undefined)?.[key];
  return at ?? "typed-by-the-agent";
}

/** Refuses at once: nothing may read an admission. */
const admitNothing = async (): Promise<never> => {
  throw new Error("admitted");
};

/** A presence check that finds the person present, recording what it was asked. */
const presenceAsked: PresenceAction[] = [];
const present: PresenceCheck = {
  require: async (action) => {
    presenceAsked.push(action);
  },
};

describe("dispatchCommand", () => {
  it("runs a command that needs the person present only past the one presence check", async () => {
    presenceAsked.length = 0;
    for (const type of types) {
      const row = commandRow(type) as CommandRow;
      const { registry, calls } = spyRegistry();
      const command = sample(type);
      const refuse: PresenceCheck = {
        require: async () => {
          throw new OpensteerError({
            code: "forbidden",
            reason: "presence-required",
            message: "x",
          });
        },
      };
      const outcome = dispatchCommand(
        personActor(context),
        command,
        { registry, presence: refuse },
        context,
      );
      // A row whose handler decides, in its own transaction, asks nothing at the door.
      if (
        row.presence === undefined ||
        row.presence === "if-the-change-needs-it" ||
        row.presence === "person-if-the-change-needs-it"
      ) {
        await outcome;
        expect(calls).toEqual([type]);
        continue;
      }
      await expect(outcome).rejects.toMatchObject({ reason: "presence-required" });
      expect(calls).toEqual([]);
      // A door without the check never runs it for the person either.
      await expect(
        dispatchCommand(personActor(context), command, { registry }, context),
      ).rejects.toMatchObject({ reason: "presence-required" });
      await dispatchCommand(
        personActor(context),
        command,
        { registry, presence: present },
        context,
      );
      expect(calls).toEqual([type]);
    }
    expect(presenceAsked.map((action) => action.name).sort()).toEqual([
      "browser.exit.set",
      "channel.chat.create",
      "connection.token.create",
      "device.exit.disable",
      "device.exit.enable",
      "machine.revoke",
      "mainComputer.change.start",
      "runner.enrollment.createLocal",
      "runner.enrollment.createPhone",
    ]);
    const revoke = presenceAsked.find((action) => action.name === "machine.revoke")!;
    expect(revoke.unlessOwnDevice).toBe(
      (sample("machine.revoke") as { machineId: string }).machineId,
    );
    expect(
      presenceAsked.find((action) => action.name === "connection.token.create"),
    ).not.toHaveProperty("unlessOwnDevice");
  });

  it("tells the presence check the key a device sets itself up with, and approving always asks", async () => {
    for (const type of [
      "runner.enrollment.createLocal",
      "runner.enrollment.createPhone",
    ] as const) {
      presenceAsked.length = 0;
      const { registry } = spyRegistry();
      const publicKeyPem = "-----BEGIN PUBLIC KEY-----\nx\n-----END PUBLIC KEY-----";
      const own = {
        ...sample(type),
        preparedIdentity: { runnerId: "run_11111111-1111-4111-8111-111111111111", publicKeyPem },
      } as HostApiCommand;
      // The check itself decides whether that key is the device this session is bound to.
      await dispatchCommand(personActor(context), own, { registry, presence: present }, context);
      expect(presenceAsked).toEqual([expect.objectContaining({ unlessOwnKey: publicKeyPem })]);
    }
    // A phone set up with its screen turns the screen on: its own key never spares the person.
    presenceAsked.length = 0;
    const withScreen = {
      ...sample("runner.enrollment.createPhone"),
      preparedIdentity: {
        runnerId: "run_11111111-1111-4111-8111-111111111111",
        publicKeyPem: "-----BEGIN PUBLIC KEY-----\nx\n-----END PUBLIC KEY-----",
      },
      screen: { target: { kind: "new" }, access: "read-write" },
    } as HostApiCommand;
    await dispatchCommand(
      personActor(context),
      withScreen,
      { registry: spyRegistry().registry, presence: present },
      context,
    );
    expect(presenceAsked).toEqual([
      expect.objectContaining({ name: "runner.enrollment.createPhone" }),
    ]);
    expect(presenceAsked[0]).not.toHaveProperty("unlessOwnKey");
    // Approving an agent's proposal of a change whose handler decides needs the person present.
    presenceAsked.length = 0;
    const { registry } = spyRegistry();
    const door = { registry, presence: present };
    await requirePresence(door, personActor(context), sample("session.revoke"), context);
    expect(presenceAsked).toEqual([]);
    await requirePresence(door, personActor(context), sample("session.revoke"), context, true);
    expect(presenceAsked.map((action) => action.name)).toEqual(["session.revoke"]);
    // Approving a `person-if-the-change-needs-it` proposal asks only when it carries a non-null connection.
    const binding = { grant: { scope: "everything" as const }, accessMode: "full-access" as const };
    for (const command of [
      { ...sample("plugins.publish"), connection: undefined } as HostApiCommand,
      { ...sample("plugins.publish"), connection: null } as HostApiCommand,
      { ...sample("plugins.connection.set"), connection: null } as HostApiCommand,
    ]) {
      presenceAsked.length = 0;
      await requirePresence(door, personActor(context), command, context, true);
      expect(presenceAsked).toEqual([]);
    }
    for (const command of [
      { ...sample("plugins.publish"), connection: binding } as HostApiCommand,
      { ...sample("plugins.connection.set"), connection: binding } as HostApiCommand,
    ]) {
      presenceAsked.length = 0;
      await requirePresence(door, personActor(context), command, context, true);
      expect(presenceAsked.map((action) => action.name)).toEqual([command.type]);
    }
  });

  it("never runs a command whose presence stops agents; person-if-the-change-needs-it lets connected agents delegate and asks connectionless callers on create/widen", async () => {
    const personOnlyPresence: CommandType[] = [];
    const connectedExecution = {
      ...standInExecution,
      agentConnection: { agentConnectionId: "conn_1" },
    } as unknown as NonNullable<import("@opensteer/database").CommandAdmission["execution"]>;
    for (const type of types) {
      const row = commandRow(type) as CommandRow;
      if (row.presence === undefined) continue;
      const { registry, calls } = spyRegistry();
      const door = {
        registry: { ...registry, [type]: { ...registry[type], accepts: "any" } } as CommandRegistry,
        admit: async () => ({ answer: "now" as const, face: 0, execution: connectedExecution }),
        scope: signedIn,
        secretDigestKey,
      };
      const outcome = await dispatchCommand(
        connection("full-access", everything),
        sample(type),
        door,
      ).catch((error: unknown) => error);
      if (presenceStopsAgent(row.presence)) {
        expect(calls, type).toEqual([]);
        if (!(outcome instanceof Error))
          expect(outcome, type).toMatchObject({ status: "ask", reason: "presence" });
      } else {
        personOnlyPresence.push(type);
        expect(calls, type).toEqual([type]);
        expect(outcome, type).toMatchObject({ status: "done" });
      }
    }
    expect(personOnlyPresence.sort()).toEqual(["plugins.connection.set", "plugins.publish"]);

    // For a connectionless caller, creating/widening asks presence; narrowing, removing, and
    // publishing without a connection run now.
    const binding = { grant: { scope: "everything" as const }, accessMode: "full-access" as const };
    for (const [command, widens, expected] of [
      [{ ...sample("plugins.publish"), connection: undefined } as HostApiCommand, true, "done"],
      [{ ...sample("plugins.publish"), connection: null } as HostApiCommand, true, "done"],
      [{ ...sample("plugins.connection.set"), connection: null } as HostApiCommand, true, "done"],
      [{ ...sample("plugins.publish"), connection: binding } as HostApiCommand, false, "done"],
      [
        { ...sample("plugins.connection.set"), connection: binding } as HostApiCommand,
        false,
        "done",
      ],
      [{ ...sample("plugins.publish"), connection: binding } as HostApiCommand, true, "ask"],
      [{ ...sample("plugins.connection.set"), connection: binding } as HostApiCommand, true, "ask"],
    ] as const) {
      const { registry, calls } = spyRegistry();
      const outcome = await dispatchCommand(run("full-access"), command, {
        registry: {
          ...registry,
          [command.type]: { ...registry[command.type], accepts: "any" },
        } as CommandRegistry,
        admit: async () => ({ answer: "now" as const, face: 0, execution: standInExecution }),
        scope: signedIn,
        pluginBindingWidens: async () => widens,
        secretDigestKey,
      });
      if (expected === "done") {
        expect(calls).toEqual([command.type]);
        expect(outcome).toMatchObject({ status: "done" });
      } else {
        expect(calls).toEqual([]);
        expect(outcome).toMatchObject({ status: "ask", reason: "presence" });
      }
    }
  });

  it("runs the person's command in the handler registered for its type, once", async () => {
    for (const type of types) {
      const { registry, calls } = spyRegistry();
      const command = sample(type);
      const actor = personActor(context);
      await dispatchCommand(actor, command, { registry, presence: present }, context);
      expect(calls).toEqual([type]);
      expect(registry[type].run).toHaveBeenCalledWith(actor, command, context);
    }
  });

  it("ends a computer-use session for the person at once, never as an ask, with nothing added (AD10 route 7)", async () => {
    // The person's Stop of a computer-use session is the handler the route called, run once:
    // the door's person path reads no admission, no scope and opens no Request, so it costs
    // what the route cost and cannot become an ask.
    const { registry, calls } = spyRegistry();
    const admit = vi.fn(async () => ({
      answer: "ask" as const,
      face: 0,
      execution: standInExecution,
    }));
    const scope = vi.fn(async () => null);
    const propose = vi.fn();
    const command = {
      type: "integration.computer.session.stop",
      idempotencyKey: "k",
      sessionId: "cus_00000000-0000-4000-8000-000000000001",
    } as unknown as HostApiCommand;
    const output = await dispatchCommand(
      personActor(context),
      command,
      { registry, admit, scope, propose } as never,
      context,
    );
    expect(output).toEqual({ type: "integration.computer.session.stop" });
    expect(calls).toEqual(["integration.computer.session.stop"]);
    expect(admit).not.toHaveBeenCalled();
    expect(scope).not.toHaveBeenCalled();
    expect(propose).not.toHaveBeenCalled();
  });

  it("only takes an existing iPhone and the Mac as agent input", async () => {
    const { registry, calls } = spyRegistry();
    const type = "iphone.screen.attach";
    const command = {
      type,
      idempotencyKey: "proposal",
      driverRunnerId: createId("runner"),
      target: { kind: "existing", deviceId: createId("device") },
    };
    const dispatch = (c: unknown) =>
      dispatchCommand(run("full-access"), c as HostApiCommand, {
        registry,
        scope: signedIn,
        secretDigestKey,
        admit: async () => ({
          answer: "ask",
          face: 0,
          reason: "approval",
          execution: standInExecution,
        }),
      });
    await expect(dispatch(command)).resolves.toMatchObject({ status: "ask" });
    for (const change of [
      { identityHash: "a".repeat(64) },
      { target: { ...command.target, expectedGeneration: 1 } },
      { target: { kind: "phone", deviceId: command.target.deviceId } },
      { target: { kind: "new", name: "Phone" } },
    ])
      await expect(dispatch({ ...command, ...change })).rejects.toMatchObject({
        code: "bad_request",
      });
    expect(calls).toEqual([]);
  });

  it("does not replace a plugin's account selection through a selected grant", async () => {
    const pluginId = "mail";
    const grant: AgentGrant = {
      scope: "selected",
      tasks: false,
      resources: [
        { kind: "plugin", target: { kind: "installed", pluginId }, access: "read-write" },
      ],
    };
    const { registry, calls } = spyRegistry();
    await expect(
      dispatchCommand(
        connection("full-access", grant),
        {
          type: "plugins.access.set",
          idempotencyKey: "account-selection",
          expectedAccountAccess: null,
          pluginId,
          access: "all",
          accountAccess: [],
        },
        {
          registry,
          scope: signedIn,
          secretDigestKey,
          admit: async () => ({
            answer: "ask",
            face: 1,
            reason: "approval",
            execution: standInExecution,
          }),
        },
      ),
    ).rejects.toMatchObject({
      code: "bad_request",
      message: expect.stringContaining("accountAccess"),
    });
    expect(calls).toEqual([]);
  });

  describe.each(agents)("for %s", (_name, agent) => {
    const executionFor = (caller: AgentCaller) =>
      (caller.kind === "connection" || caller.agentConnection
        ? { ...standInExecution, agentConnection: { agentConnectionId: "conn_1" } }
        : standInExecution) as unknown as NonNullable<
        import("@opensteer/database").CommandAdmission["execution"]
      >;
    /** The rule's own answer for this agent, as `admitCommand` would give it on live facts. */
    const byRule = async (caller: AgentCaller, command: HostApiCommand) => {
      const face = commandFace(command);
      const rule = commandRule(commandTable[command.type] as CommandRow, face, {
        connection:
          caller.kind === "connection"
            ? { grant: caller.grant.scope }
            : caller.agentConnection
              ? { grant: caller.agentConnection.grant.scope }
              : null,
        mode: caller.accessMode,
        reach: true,
        ownWork: true,
      });
      return { ...rule, face, execution: executionFor(caller) };
    };
    /** An admission that lets everything through: the door alone must still hold the line. */
    const always = async (caller: AgentCaller) => ({
      answer: "now" as const,
      face: 0,
      execution: executionFor(caller),
    });

    it.each([
      ["the rule", byRule],
      ["an admission that says now to everything", always],
    ])(
      "never gives a command to a handler written for the person, for any type (%s)",
      async (_admission, admit) => {
        // Generated from the table: every family, every type. A handler that takes the session's
        // user as authority would make the agent the owner: an ask waits for the person, and a
        // command the rule runs now reaches no handler at all.
        const { registry, calls } = spyRegistry();
        for (const type of types) {
          const command = sample(type);
          const admitted = await admit(agent, command);
          const held = holds(agent, type);
          const answer = held ? admitted.answer : "not_found";
          const outcome = dispatchCommand(agent, command, {
            registry,
            admit,
            scope: signedIn,
            secretDigestKey,
          });
          const presenceAsks =
            presenceStopsAgent((commandTable[type] as CommandRow).presence) ||
            ((commandTable[type] as CommandRow).presence === "person-if-the-change-needs-it" &&
              agent.kind !== "connection" &&
              !agent.agentConnection &&
              "connection" in command &&
              command.connection != null);
          if (held && !parses(type))
            await expect(outcome, type).rejects.toMatchObject({ code: "bad_request" });
          else if (answer === "not_found")
            await expect(outcome, type).rejects.toMatchObject({
              code: "not_found",
              message: "That item is unavailable.",
            });
          else if (answer === "now" && !presenceAsks)
            // Every type the rule runs has an agents' handler (`listing-truth.test.ts`); a
            // handler written for the person is never given the command: the door stops instead.
            await expect(outcome, type).rejects.toMatchObject({
              code: "internal",
              message: `No agent handler for ${type}`,
            });
          else if (answer === "now")
            await expect(outcome, type).resolves.toMatchObject({
              status: "ask",
              reason: "presence",
            });
          else {
            // An ask about an ask points at the Request the person already has; others wait.
            const row = commandTable[type] as CommandRow;
            const face = admitted.face;
            const pointsAtRequest =
              face !== undefined &&
              row.answersAsk?.faces.includes(face) &&
              (row.answersAsk.of as (c: HostApiCommand) => { kind: string })(command).kind ===
                "request";
            await expect(outcome, type).resolves.toMatchObject({
              status: pointsAtRequest ? "pending" : "ask",
            });
          }
        }
        expect(calls).toEqual([]);
      },
    );

    it("reads every command the person's own screen holds as not found", async () => {
      const { registry } = spyRegistry();
      for (const type of types)
        if ((commandTable[type] as CommandRow).faces.every((f) => f.class === "person-view"))
          await expect(
            dispatchCommand(agent, sample(type), {
              registry,
              admit: byRule,
              scope: signedIn,
              secretDigestKey,
            }),
            type,
          ).rejects.toThrow("That item is unavailable.");
    });
  });

  it("settles an outside command whose handler throws after acting as unknown (G4, rule 4)", async () => {
    const thrown = new Error("The computer stopped answering mid-revoke");
    const registry = {
      ...spyRegistry().registry,
      "machine.access.session.stop": {
        accepts: "any",
        run: async () => {
          throw thrown;
        },
      },
    } as unknown as CommandRegistry;
    const settled: string[] = [];
    const door = {
      registry,
      admit: async () => ({ answer: "now" as const, face: 0, execution: standInExecution }),
      scope: signedIn,
      secretDigestKey,
      attempts: {
        begin: async () => ({ kind: "begun" as const, id: "cat_1" }),
        settle: async (_id: string, state: string) => {
          settled.push(state);
        },
      },
    };
    const outcome = dispatchCommand(
      run("full-access"),
      sample("machine.access.session.stop"),
      door,
    );
    await expect(outcome).rejects.toBeInstanceOf(OperationOutcomeUnknown);
    expect(settled).toEqual(["unknown"]);
  });

  it("counts an agent's command for the seal from before its admission until its answer", async () => {
    const { registry } = spyRegistry();
    const steps: string[] = [];
    const door = {
      registry,
      admit: async () => {
        steps.push("admit");
        return { answer: "ask" as const, face: 0, execution: standInExecution };
      },
      scope: signedIn,
      secretDigestKey,
      counted: async <T>(apply: () => Promise<T>) => {
        steps.push("counted");
        try {
          return await apply();
        } finally {
          steps.push("released");
        }
      },
    };
    await dispatchCommand(run("full-access"), sample("thread.rename"), door);
    expect(steps).toEqual(["counted", "admit", "released"]);
  });

  it("reads a folder install like a kind the schema does not know, for every agent (rule 5)", async () => {
    const { registry } = spyRegistry();
    const asked = async () => ({ answer: "ask" as const, face: 0, execution: standInExecution });
    const install = (source: Record<string, unknown>) =>
      ({
        type: "plugins.install",
        idempotencyKey: "install-1",
        source,
      }) as unknown as HostApiCommand;
    const refusal = (caller: AgentCaller, source: Record<string, unknown>) =>
      dispatchCommand(caller, install(source), {
        registry,
        admit: asked,
        scope: signedIn,
        secretDigestKey,
      }).catch((error: unknown) => error);
    // A folder is published with plugins.publish; install takes a catalog entry or a URL.
    for (const caller of [
      connection("full-access", everything),
      run("full-access", everything),
      run("full-access"),
    ]) {
      const folder = await refusal(caller, { kind: "folder", directory: "draft" });
      const unknown = await refusal(caller, { kind: "unheard-of", directory: "draft" });
      expect(folder).toMatchObject({ code: "bad_request" });
      expect(folder).toEqual(unknown);
    }
  });

  it("refuses an agent's command that carries a value only the person types, nested included", async () => {
    const { registry, calls } = spyRegistry();
    const admitted = async () => ({ answer: "ask" as const, face: 0, execution: standInExecution });
    for (const type of types) {
      const row = commandTable[type] as CommandRow;
      for (const path of row.secretFields ?? [])
        await expect(
          dispatchCommand(run("full-access"), withPath(sample(type), path, "typed-by-the-agent"), {
            registry,
            admit: admitted,
            scope: signedIn,
            secretDigestKey,
          }),
          `${type}.${path}`,
        ).rejects.toMatchObject({
          code: row.faces.every((face) => face.personOnly) ? "not_found" : "bad_request",
        });
    }
    // Only those paths: a custom sign-in app proposed without its client secret is fine.
    await expect(
      dispatchCommand(
        run("full-access"),
        {
          type: "plugin.oauthApp.save",
          idempotencyKey: "k",
          input: { issuer: "https://issuer.example", clientId: "client" },
        } as HostApiCommand,
        { registry, admit: admitted, scope: signedIn, secretDigestKey },
      ),
    ).resolves.toMatchObject({ status: "ask" });
    expect(calls).toEqual([]);
  });

  it("points an ask about an ask at the Request the person already has, opening nothing", async () => {
    const theirs = "req_00000000-0000-4000-8000-0000000000aa";
    const { registry, calls } = spyRegistry();
    const proposed: string[] = [];
    const door = {
      registry,
      scope: signedIn,
      secretDigestKey,
      admit: async () => ({
        answer: "ask" as const,
        face: 0,
        reason: "approval" as const,
        execution: standInExecution,
      }),
      propose: async () => {
        proposed.push("opened");
        return {
          status: "pending" as const,
          requestId: "req_new" as never,
          existing: false,
          onPending: "hold" as const,
          waitingFor: "approval" as const,
        };
      },
    };
    await expect(
      dispatchCommand(
        run("full-access"),
        {
          type: "browser.sign-in.respond",
          idempotencyKey: "k",
          requestId: theirs,
          decision: { decision: "allow", sourceId: "bsr_00000000-0000-4000-8000-0000000000bb" },
        } as unknown as HostApiCommand,
        door,
      ),
    ).resolves.toEqual({
      status: "pending",
      requestId: theirs,
      reason: "approval",
      existing: true,
      answers: { kind: "request", id: theirs },
    });
    expect(proposed).toEqual([]);
    // Anything else that waits for the person is put to them once.
    await expect(
      dispatchCommand(run("full-access"), sample("harness.rename"), door),
    ).resolves.toMatchObject({
      status: "pending",
      requestId: "req_new",
    });
    expect(proposed).toEqual(["opened"]);
    expect(calls).toEqual([]);
  });

  it("answers a type the caller does not hold before touching its input (D8)", async () => {
    const { registry, calls } = spyRegistry();
    const admit = async () => {
      throw new Error("A type the caller does not hold was admitted");
    };
    for (const [name, agent] of agents)
      for (const type of types) {
        if (holds(agent, type)) continue;
        // What reaches the agent: everything but where in the Home it was thrown.
        const said = (error: unknown) => {
          const { code, message, reason, next, details } = error as OpensteerError;
          return JSON.stringify({ code, message, reason, next, details });
        };
        const malformed = dispatchCommand(agent, { type } as unknown as HostApiCommand, {
          registry,
          admit,
          scope: signedIn,
          secretDigestKey,
        }).catch(said);
        const wellFormed = dispatchCommand(agent, sample(type), {
          registry,
          admit,
          scope: signedIn,
          secretDigestKey,
        }).catch(said);
        const [left, right] = await Promise.all([malformed, wellFormed]);
        expect(left, `${name} ${type}`).toBe(right);
        expect(JSON.parse(left as string)).toMatchObject({
          code: "not_found",
          message: "That item is unavailable.",
        });
      }
    expect(calls).toEqual([]);
    // A held type is read with its schema: a malformed one may say what is wrong.
    await expect(
      dispatchCommand(run("full-access"), { type: "thread.rename" } as unknown as HostApiCommand, {
        registry,
        admit,
        scope: signedIn,
        secretDigestKey,
      }),
    ).rejects.toMatchObject({ code: "bad_request" });
  });

  it("names what replaced a type 0.1.808 had to an agent that holds it, touching nothing (kept for 0.1.808)", async () => {
    const { registry, calls } = spyRegistry();
    const door = {
      registry,
      admit: async () => {
        throw new Error("A retired type was admitted");
      },
      scope: signedIn,
      secretDigestKey,
    };
    const unavailable = { code: "not_found", message: "That item is unavailable." };
    let told = 0;
    let notTold = 0;
    for (const [name, agent] of agents) {
      const retired = { type: "app.host.deploy", appId: "app_x" } as unknown as HostApiCommand;
      // A caller that does not hold the replacement learns nothing of it.
      const held = holds(agent, "plugins.hosted.deploy");
      if (held) told++;
      else notTold++;
      await expect(dispatchCommand(agent, retired, door), name).rejects.toMatchObject(
        held
          ? {
              code: "bad_request",
              message:
                "app.host.deploy is now plugins.hosted.deploy. An app is now a plugin, and its ID is the same: pass it as pluginId.",
            }
          : unavailable,
      );
      // Any other type it does not know still reads as nothing at all.
      await expect(
        dispatchCommand(agent, { type: "app.open" } as unknown as HostApiCommand, door),
      ).rejects.toMatchObject(unavailable);
    }
    // Both answers were given: the narrowly granted connection is among those not told.
    expect({ told: told > 0, notTold: notTold > 0 }).toEqual({ told: true, notTold: true });
    expect(holds(connection("full-access", selected), "plugins.hosted.deploy")).toBe(false);
    // A caller that is gone is told nothing.
    await expect(
      dispatchCommand(
        run("full-access"),
        { type: "app.host.deploy" } as unknown as HostApiCommand,
        { ...door, scope: async () => "gone" as const },
      ),
    ).rejects.toMatchObject(unavailable);
    expect(calls).toEqual([]);
  });

  it("answers not found before anything else is said, secrets included", async () => {
    const { registry, calls } = spyRegistry();
    const outside = async () => ({
      answer: "not_found" as const,
      face: 0,
      execution: standInExecution,
    });
    const fixed = { code: "not_found", message: "That item is unavailable." };
    // An unknown type reads like something that does not exist, never a crash.
    await expect(
      dispatchCommand(
        connection("full-access", selected),
        { type: "no.such.command", idempotencyKey: "k" } as unknown as HostApiCommand,
        { registry, admit: outside, scope: signedIn, secretDigestKey },
      ),
    ).rejects.toMatchObject(fixed);
    // Outside the grant with a secret in it: the same not found, not "leave it out".
    for (const type of types)
      for (const path of parses(type)
        ? ((commandTable[type] as CommandRow).secretFields ?? [])
        : [])
        await expect(
          dispatchCommand(
            connection("full-access", selected),
            withPath(sample(type), path, validSecret(type, path)),
            { registry, admit: outside, scope: signedIn, secretDigestKey },
          ),
          `${type}.${path}`,
        ).rejects.toMatchObject(fixed);
    expect(calls).toEqual([]);
  });

  it("refuses secretFields on commands without agentMaySet even when runsNow is true (S1)", async () => {
    const { registry, calls } = spyRegistry();
    const row = commandTable["plugins.server.secrets.set"] as CommandRow & { step: string };
    const originalStep = row.step;
    row.step = "A";
    const anyRegistry = {
      ...registry,
      "plugins.server.secrets.set": {
        accepts: "any" as const,
        run: async (_actor: unknown, command: HostApiCommand) => {
          calls.push(command.type);
          return { type: command.type } as never;
        },
      },
    };
    try {
      await expect(
        dispatchCommand(
          run("full-access"),
          withPath(
            sample("plugins.server.secrets.set"),
            "secrets",
            validSecret("plugins.server.secrets.set", "secrets"),
          ),
          {
            registry: anyRegistry as never,
            admit: async () => ({ answer: "now", face: 0, execution: standInExecution }),
            scope: signedIn,
            secretDigestKey,
          },
        ),
      ).rejects.toMatchObject({ code: "bad_request", message: /Leave secrets out/u });
      expect(calls).toEqual([]);
    } finally {
      row.step = originalStep;
    }
  });

  it("keys stored secret digests with a private Host key so ledger fields alone cannot test guesses (R2)", async () => {
    const { registry } = spyRegistry();
    let capturedRequest: Record<string, unknown> | undefined;
    const anyRegistry = {
      ...registry,
      "trigger.secrets.set": {
        accepts: "any" as const,
        run: async (
          _actor: unknown,
          command: HostApiCommand,
          options?: {
            readonly authority?: {
              readonly identity?: { readonly request?: Record<string, unknown> };
            };
          },
        ) => {
          capturedRequest = options?.authority?.identity?.request;
          return { type: command.type, secretNames: ["PIN"] } as never;
        },
      },
    };
    const caller = run("full-access");
    await dispatchCommand(
      caller,
      {
        type: "trigger.secrets.set",
        triggerId: createId("trigger"),
        idempotencyKey: "r2-pin-key",
        set: { PIN: "0421" },
      },
      {
        registry: anyRegistry as never,
        admit: async () => ({ answer: "now", face: 1, execution: standInExecution }),
        scope: signedIn,
        secretDigestKey,
      },
    );
    expect(capturedRequest).toBeDefined();
    expect(capturedRequest).not.toHaveProperty("set");
    const storedDigest = (capturedRequest?.__secretDigests as Record<string, string> | undefined)
      ?.set;
    expect(storedDigest).toMatch(/^[0-9a-f]{64}$/u);
    // An attacker who only sees requestedBy + idempotencyKey from the ledger cannot match "0421".
    const offlineGuess = createHmac("sha256", `${caller.userId}:r2-pin-key`)
      .update(JSON.stringify({ PIN: "0421" }))
      .digest("hex");
    expect(storedDigest).not.toBe(offlineGuess);
  });

  it("decides whether a caller holds a type from its grant as the Home has it now (X15)", async () => {
    const { registry, calls } = spyRegistry();
    // Signed in with everything; since then narrowed to selected, opened to anyone, or ended.
    const agent = connection("full-access", everything);
    // Not even valid: a type it no longer holds must not say what is wrong with its input.
    const bad = { type: "harness.rename", idempotencyKey: "k" } as unknown as HostApiCommand;
    const narrowed = { scope: "selected" as const, grant: selected, mode: "full-access" as const };
    for (const now of [narrowed, "gone" as const])
      await expect(
        dispatchCommand(agent, bad, {
          registry,
          admit: admitNothing,
          scope: async () => now,
          secretDigestKey,
        }),
        String(now),
      ).rejects.toMatchObject({ code: "not_found", message: "That item is unavailable." });
    expect(calls).toEqual([]);
  });

  it("lists a type exactly where the door holds it, and parses nothing it does not (AD1)", async () => {
    const shapes: Record<string, AgentGrant> = {
      empty: { scope: "selected", tasks: false, resources: [] },
      tasks: { scope: "selected", tasks: true, resources: [] },
      profile: {
        scope: "selected",
        tasks: false,
        resources: [
          { kind: "browser-profile", profileId: "bpr_00000000-0000-4000-8000-000000000001" },
        ],
      },
      plugin: {
        scope: "selected",
        tasks: false,
        resources: [
          {
            kind: "plugin",
            target: { kind: "installed", pluginId: "notes" },
            access: "read-write",
          },
        ],
      },
      everything: { scope: "everything" },
    } as unknown as Record<string, AgentGrant>;
    for (const [name, grant] of Object.entries(shapes)) {
      const agent = connection("full-access", grant);
      const door = {
        registry: spyRegistry().registry,
        admit: async () => ({ answer: "now" as const, face: 0, execution: standInExecution }),
        scope: async () => ({ scope: grant.scope, grant, mode: "full-access" as const }),
        secretDigestKey,
      };
      for (const type of types) {
        const listed = commandHolds(type, { scope: grant.scope, grant, mode: "full-access" });
        // Not even valid: only a type it holds may say what is wrong with its input.
        const answer = await dispatchCommand(
          agent,
          { type, idempotencyKey: "k" } as unknown as HostApiCommand,
          door,
        ).then(
          () => "ran",
          (error: OpensteerError) => error.code,
        );
        expect(answer === "not_found", `${type} for ${name}`).toBe(!listed);
      }
    }
    // The reader's case: a grant with no plugin, removing one, is told nothing of its input.
    expect(
      commandHolds("plugins.remove", {
        scope: "selected",
        grant: shapes.tasks!,
        mode: "full-access",
      }),
    ).toBe(false);
  });

  it("refuses at runtime a person's actor that personActor did not make", async () => {
    const { registry, calls } = spyRegistry();
    const real = personActor(context);
    const command = sample("thread.rename");
    for (const [label, forged] of [
      ["a structural copy", { kind: "person", userId, session }],
      ["a spread copy", { ...real }],
      ["a cast", JSON.parse(JSON.stringify(real))],
    ] as const)
      await expect(
        dispatchCommand(forged as unknown as PersonActor, command, { registry }, context),
        label,
      ).rejects.toMatchObject({ code: "unauthorized" });
    expect(calls).toEqual([]);
    await dispatchCommand(real, command, { registry }, context);
    expect(calls).toEqual(["thread.rename"]);
  });

  it("lets only a held session stand for the person", () => {
    const handler = {} as PersonCommandHandler<"thread.rename">;
    const command = sample("thread.rename") as Extract<HostApiCommand, { type: "thread.rename" }>;
    const agent = run("full-access");
    if (Math.random() > 2) {
      // @ts-expect-error A user id is not the person: only personActor(context) makes one.
      const forged: PersonActor = { kind: "person", userId, session };
      // @ts-expect-error A handler written for the person cannot be given an agent.
      void handler.run(agent, command, context);
      void forged;
    }
    const dispatchAsAgent = () =>
      dispatchCommand(agent, command, {
        registry: spyRegistry().registry,
        admit: admitNothing,
        scope: signedIn,
        secretDigestKey,
      });
    // An agent's dispatch never hands back a handler's raw output: what it may read, or what waits.
    expectTypeOf<ReturnType<typeof dispatchAsAgent>>().toEqualTypeOf<
      Promise<AgentCommandOutcome>
    >();
    expect(() => personActor({ session: null } as unknown as HostApiServerContext)).toThrow(
      "Authentication required",
    );
  });
});
