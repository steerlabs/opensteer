import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createId } from "@opensteer/core";
import { hostApi } from "./host-api.js";
import {
  commandAgentOutput,
  commandMayNarrow,
  commandEffect,
  commandFamilies,
  commandResourceKey,
  commandTable,
  effectClasses,
  redactToolArgumentsForStorage,
  type CommandResource,
  type CommandRow,
  type CommandType,
} from "./command-table.js";
import {
  commandAskedWords,
  commandDoneWords,
  commandEditor,
  commandGives,
  commandPastTenseKnown,
  commandSentence,
  commandTitles,
} from "./command-words.js";
import { decidingInputPaths } from "./command-inputs.test-support.js";
import { sampleCommand } from "./command-samples.test-support.js";
import expected from "./command-table.rows.json" with { type: "json" };

interface ExpectedFace {
  readonly when: string | null;
  readonly class: string;
}
interface ExpectedRow {
  readonly type: string;
  readonly family: string;
  readonly faces: readonly ExpectedFace[];
  /** Where its handler's effect can be, read from the handler, with that line. */
  readonly effect?: {
    readonly where: string;
    readonly why: string;
    /** It starts something that goes on after the command returns. */
    readonly ongoing?: boolean;
    /** Why an ongoing effect needs no `lineage` face: it is the caller's own lineage. */
    readonly lineageWhy?: string;
  };
}
const rows = expected.rows as readonly ExpectedRow[];

/** Every member of the command union, by its `type` literal; a type may have several variants. */
function unionMembers(): Map<string, z.ZodObject[]> {
  const members = new Map<string, z.ZodObject[]>();
  for (const option of (
    hostApi["commands.dispatch"].payload as unknown as z.ZodUnion<z.ZodObject[]>
  ).options) {
    const literal = option.shape.type as z.ZodLiteral<string>;
    const type = literal.value;
    members.set(type, [...(members.get(type) ?? []), option]);
  }
  return members;
}

/** Whether a JSON Schema has a property at this path, through objects, unions and $refs. */
function hasPath(schema: unknown, path: readonly string[], root: unknown = schema): boolean {
  if (!schema || typeof schema !== "object") return false;
  const node = schema as Record<string, unknown>;
  if (typeof node.$ref === "string") {
    const target = node.$ref
      .replace(/^#\//u, "")
      .split("/")
      .reduce<unknown>((at, key) => (at as Record<string, unknown> | undefined)?.[key], root);
    return hasPath(target, path, root);
  }
  for (const key of ["anyOf", "oneOf", "allOf"] as const)
    if (Array.isArray(node[key]) && node[key].some((option) => hasPath(option, path, root)))
      return true;
  if (path.length === 0) return true;
  const properties = node.properties as Record<string, unknown> | undefined;
  return properties?.[path[0]!] !== undefined && hasPath(properties[path[0]!], path.slice(1), root);
}

it("takes no row that makes, widens another's or identifies a thing without what it adds", () => {
  const facts = { family: "chats", governsKinds: ["home"], governs: () => home } as const;
  const home: CommandResource = { kind: "home", id: null };
  const widens = { ...facts, scope: "home", faces: [{ class: "widen-other" }] } as const;
  const makes = { ...facts, scope: "new", faces: [{ class: "widen-self" }] } as const;
  const identifies = { ...facts, scope: "home", faces: [{ class: "identity" }] } as const;
  const rows: CommandRow[] = [
    { ...widens, adds: "agents" },
    { ...makes, adds: null },
    // @ts-expect-error -- `adds` has to be said.
    widens,
    // @ts-expect-error -- `adds` has to be said.
    makes,
    // @ts-expect-error -- `adds` has to be said.
    identifies,
  ];
  expect(rows).toHaveLength(5);
});

describe("the command table", () => {
  it("keeps private faces separate from agent proposals and Home session access", () => {
    for (const [type, row] of Object.entries(commandTable))
      if (row.faces.some((face) => face.personOnly)) {
        expect(row.personProposal, type).toBeUndefined();
        expect(row.personOnHome, type).toBeUndefined();
      }
  });

  it("uses install for both adding and moving a server", () => {
    expect(unionMembers().has("plugins.server.place")).toBe(false);
    expect(unionMembers().has("plugins.server.install")).toBe(true);
  });
  it("leaves retired commands out of the Home API", () => {
    const commands = unionMembers();
    for (const type of [
      "browser.pool.restart",
      "browser.pool.notice.seen",
      "backup.run",
      "ui.update",
      "viewer.timeZone.update",
      "browser.session.dismiss",
    ])
      expect(commands.has(type), type).toBe(false);
  });
  it("has exactly one row for every command type the Home accepts", () => {
    // A type added to the union without a row fails here (and fails to compile in the table).
    const types = [...unionMembers().keys()].sort();
    expect(Object.keys(commandTable).sort()).toEqual(types);
    expect(rows.map((row) => row.type).sort()).toEqual(types);
    expect(types).toHaveLength(188);
  });

  it("says what the data file says, row by row and face by face", () => {
    for (const row of rows) {
      const table = commandTable[row.type as CommandType];
      expect({ type: row.type, family: table.family }).toEqual({
        type: row.type,
        family: row.family,
      });
      expect(
        table.faces.map((face) => (face.also ? `${face.class} + ${face.also}` : face.class)),
        row.type,
      ).toEqual(row.faces.map((face) => face.class));
      // Two faces are told apart by the input or, failing that, by the store.
      expect(table.faces.length > 1, row.type).toBe(table.face !== undefined);
    }
  });

  it("requires human approval to move Opensteer", () => {
    const start = commandTable["mainComputer.change.start"];
    expect(start.requiresHumanApproval).toBe(true);
    expect(start.faces.every((face) => face.personOnly === true)).toBe(true);
    expect(commandTable["mainComputer.change.cancel"].requiresHumanApproval).toBeUndefined();
  });

  it("lets only the person stop and resume an agent, and Stop still runs on a sealed Home", () => {
    const stop = commandTable["agent.stop"];
    expect({ scope: stop.scope, faces: stop.faces }).toEqual({
      scope: "connection",
      faces: [{ class: "narrow", personOnly: true }],
    });
    expect(commandTable["agent.resume"].faces.every((face) => face.personOnly === true)).toBe(true);
    const may = (type: "agent.stop" | "agent.resume") =>
      commandMayNarrow({ idempotencyKey: "k", type, connectionId: "mcn_1" } as never);
    expect([may("agent.stop"), may("agent.resume")]).toEqual([true, false]);
  });

  it("tells a command that may only take authority away from one that gives or changes", () => {
    const may = (input: Record<string, unknown>) =>
      commandMayNarrow({ idempotencyKey: "k", ...input } as never);
    expect(may({ type: "connection.revoke", connectionId: "c" })).toBe(true);
    expect(may({ type: "session.revoke", sessionId: "s" })).toBe(true);
    expect(may({ type: "machine.revoke", machineId: "m" })).toBe(true);
    expect(may({ type: "connection.authorize", decision: { kind: "deny" } })).toBe(true);
    // Only the stored rules can tell a choice that takes away from one that gives: it may narrow.
    expect(may({ type: "access.set", change: { kind: "files", deviceId: "d" } })).toBe(true);
    expect(may({ type: "connection.authorize", decision: { kind: "approve" } })).toBe(false);
    expect(may({ type: "thread.rename", threadId: "t", title: "x" })).toBe(false);
    expect(may({ type: "thread.sendMessage", threadId: "t" })).toBe(false);
    expect(may({ type: "connection.token.create" })).toBe(false);
  });

  it("uses only known families and classes", () => {
    for (const row of Object.values(commandTable)) {
      expect(commandFamilies).toContain(row.family);
      for (const face of row.faces) expect(effectClasses).toContain(face.class);
    }
  });

  it("names only secret paths every variant of the command has, nested ones included", () => {
    const members = unionMembers();
    for (const [type, row] of Object.entries(commandTable)) {
      for (const path of row.secretFields ?? [])
        for (const member of members.get(type) ?? []) {
          const schema = z.toJSONSchema(member, { unrepresentable: "any", io: "input" });
          expect(hasPath(schema, path.split(".")), `${type}.${path}`).toBe(true);
        }
    }
    // The reviewer's two: a nested client secret is named; the rest of the input is not.
    expect(commandTable["plugin.authorization.begin"].secretFields).toEqual([
      "input.client.clientSecret",
    ]);
    expect(commandTable["plugin.oauthApp.save"].secretFields).toEqual(["input.clientSecret"]);
  });

  it("gives a face to every input that lifts a gate, releases a login or turns on automatic", () => {
    const face = (type: CommandType, input: Record<string, unknown>) =>
      (commandTable[type] as unknown as { face?: (c: unknown) => number | undefined }).face?.({
        type,
        idempotencyKey: "k",
        ...input,
      });
    const classOf = (type: CommandType, input: Record<string, unknown>) => {
      const index = face(type, input);
      return index === undefined ? "the store decides" : commandTable[type].faces[index]!.class;
    };
    const password = "browser.password-sign-in.respond";
    expect(classOf(password, { decision: { kind: "approve" } })).toBe("approve");
    expect(classOf(password, { decision: { kind: "approve-card" } })).toBe("approve");
    expect(classOf(password, { decision: { kind: "decline" } })).toBe("narrow");
    const defaults = "execution.preferences.remember";
    expect(classOf(defaults, {})).toBe("preference");
    expect(classOf(defaults, { allowedModels: null })).toBe("the store decides");
    expect(classOf(defaults, { accessMode: "approval-required" })).toBe("preference");
    expect(classOf(defaults, { accessMode: "full-access" })).toBe("the store decides");
    const schedule = "plugins.schedule.configure";
    expect(classOf(schedule, { enabled: true })).toBe("widen-self");
    expect(classOf(schedule, { enabled: false })).toBe("narrow");
    expect(classOf("connection.authorize", { decision: { kind: "deny" } })).toBe("narrow");
    expect(classOf("connection.authorize", { decision: { kind: "approve" } })).toBe("widen-other");
  });

  it("asks before an engine account sends what tasks say to another server", () => {
    const classOf = (config?: Record<string, string>) => {
      const row = commandTable["harness.create"] as unknown as {
        face?: (c: unknown) => number | undefined;
        faces: readonly { class: string }[];
      };
      const index = row.face?.({ type: "harness.create", ...(config ? { config } : {}) }) ?? 0;
      return row.faces[index]!.class;
    };
    // The engine's own default endpoint, and a model server on this device, stay as they are.
    expect(classOf()).toBe("widen-self");
    expect(classOf({ baseUrl: "http://127.0.0.1:11434/v1" })).toBe("widen-self");
    expect(classOf({ baseUrl: "http://localhost:1234/v1" })).toBe("widen-self");
    expect(classOf({ baseUrl: "http://[::1]:8080/v1" })).toBe("widen-self");
    // Any other server receives the conversation; so does a Google Cloud project it names.
    expect(classOf({ baseUrl: "https://openrouter.ai/api/v1" })).toBe("widen-other");
    expect(classOf({ baseUrl: "http://192.168.1.20:11434/v1" })).toBe("widen-other");
    expect(classOf({ baseUrl: "not a url" })).toBe("widen-other");
    expect(classOf({ gcpProject: "someone-else", gcpLocation: "us-central1" })).toBe("widen-other");
    expect(classOf({ gcpLocation: "us-central1" })).toBe("widen-self");
  });

  it("requires Full access where today's automation tools do (D1)", () => {
    const faceOf = (type: CommandType, input: Record<string, unknown>) => {
      const row = commandTable[type] as unknown as {
        face?: (c: unknown) => number | undefined;
        faces: readonly { class: string; fullAccess?: true }[];
      };
      return row.faces[row.face?.({ type, ...input }) ?? 0]!;
    };
    expect(faceOf("trigger.create", { input: {} }).fullAccess).toBe(true);
    expect(faceOf("trigger.update", { input: { script: {} } }).fullAccess).toBe(true);
    // A rename registers no code: the mode decides it, as any other change of the agent's own.
    expect(faceOf("trigger.update", { input: { name: "New" } }).fullAccess).toBeUndefined();
  });

  it("shares only the published build identity and predecessor across a grant", () => {
    const type = "ui.publish";
    const build = {
      buildId: "uib_00000000-0000-4000-8000-000000000001",
      platform: "mobile",
      replaces: null,
    };
    const output = {
      type,
      build: { ...build, author: { label: "private" }, review: { taskId: "private" } },
      diagnostics: "private",
    };
    expect(commandAgentOutput({ type } as never, output, true)).toEqual({ type, build });
    expect(commandAgentOutput({ type } as never, { type }, true)).toEqual({ type });
    expect(commandTable[type].after?.({ type })).toBeUndefined();
  });

  it("returns an agent nothing a secret or identity command hands out, and names changes in the Home's words", () => {
    expect(
      commandAgentOutput({ type: "runner.enrollment.createLocal" } as never, {
        type: "runner.enrollment.createLocal",
        token: "one-use",
      }),
    ).toEqual({ type: "runner.enrollment.createLocal" });
    expect(
      commandAgentOutput({ type: "thread.rename" } as never, { type: "thread.rename", ok: true }),
    ).toEqual({ type: "thread.rename", ok: true });
    expect(
      commandSentence({ type: "thread.rename", threadId: "thr_1", title: "x" } as never, (r) =>
        r.kind === "task" ? "“Tidy up”" : null,
      ),
    ).toBe("Rename a task: “Tidy up”");
    expect(commandSentence({ type: "harness.default.set" } as never, () => null)).toBe(
      "Make an AI engine account the default",
    );
  });

  it("says what a command gives only where its own input makes that true", () => {
    const gives = (type: CommandType, input: object) => {
      const command = { type, ...input } as never;
      return commandGives(command, commandTable[type].face?.(command) ?? 0);
    };
    // Turning a thing off gives nothing, whatever turning it on would give.
    expect(gives("skill.enabled.set", { enabled: true })).toBe("Agents could use it again.");
    expect(gives("skill.enabled.set", { enabled: false })).toBeNull();
    expect(gives("plugins.schedule.configure", { enabled: true })).toBe(
      "Its scheduled runs would start by themselves.",
    );
    expect(gives("plugins.schedule.configure", { enabled: false })).toBeNull();
    expect(gives("channel.connection.status.set", { status: "connected" })).toBe(
      "Its chats reach your agents again.",
    );
    for (const status of ["paused", "revoked"])
      expect(gives("channel.connection.status.set", { status })).toBeNull();
    const remote = (intent: object) => gives("personal.remoteAccess.request", { intent });
    expect(remote({ action: "configure", mode: "connect" })).toMatch(/over the internet\.$/u);
    expect(remote({ action: "configure", mode: "private" })).toMatch(
      /over your private network\.$/u,
    );
    for (const intent of [
      { action: "configure", mode: "off" },
      { action: "unlink" },
      { action: "repair" },
      { action: "rotate" },
      { action: "recover" },
    ])
      expect(remote(intent), JSON.stringify(intent)).toBeNull();
    // A favorite chooses no model for new tasks.
    expect(gives("execution.preferences.remember", { favorite: {} })).toBeNull();
    expect(gives("execution.preferences.remember", { selection: {} })).toBe(
      "New tasks would use the selected model.",
    );
    expect(gives("plugins.share.grant", { kind: "link" })).toMatch(
      /, until you turn the link off\.$/u,
    );
    expect(
      gives("plugins.share.grant", { kind: "link", expiresAt: "2027-01-01T00:00:00Z" }),
    ).toMatch(/, until the link expires or you turn the link off\.$/u);
    // Only the Home can compare these with what is stored, and it says them itself.
    for (const type of ["access.set", "connection.update"] as const)
      for (const face of commandTable[type].faces.keys())
        expect(commandGives({ type } as never, face)).toBeNull();
    // None of these is about who the person is.
    expect(gives("harness.install", {})).toBeNull();
    expect(gives("device.exit.enable", {})).toMatch(/internet address\.$/u);
    expect(gives("thread.input.edit", {})).toBe("The changed message would be sent as yours.");
    expect(commandTitles["browser.session.sign-in"]).toContain("a browser your agents use");
    expect(gives("browser.session.sign-in", {})).toBeNull();
    // Owner-authority sentence on automations: only on lineage-bearing faces with runsAsOwner.
    const macPlace = { where: "on your Mac", name: null, as: "you" } as const;
    expect(
      commandGives({ type: "trigger.status.set", status: "active" } as never, 2, null, {
        runsAsOwner: true,
      }),
    ).toBe("It will still use your access.");
    for (const [status, face] of [
      ["paused", 0],
      ["archived", 1],
    ] as const) {
      expect(
        commandGives({ type: "trigger.status.set", status } as never, face, null, {
          runsAsOwner: true,
        }),
      ).toBeNull();
    }
    expect(
      commandGives({ type: "trigger.update", input: { name: "Renamed" } } as never, 0, macPlace, {
        runsAsOwner: true,
      }),
    ).toBeNull();
    expect(
      commandGives(
        { type: "trigger.update", input: { script: { text: "ok" } } } as never,
        1,
        macPlace,
        { secretCount: 2, runsAsOwner: true },
      ),
    ).toBe(
      "Its script runs on your Mac, as you. The new script receives this automation's 2 secrets. It will still use your access.",
    );
  });

  it("says for every command whether a throw can mean it happened, from its handler (X1)", () => {
    const missing: string[] = [];
    for (const row of rows) {
      const table = commandTable[row.type as CommandType];
      if (!row.effect || !["database", "outside"].includes(row.effect.where)) {
        missing.push(`${row.type}: no verdict`);
        continue;
      }
      // Each verdict names the handler's file and line it was read from.
      if (!/[a-z-]+\.ts:\d+/u.test(row.effect.why)) missing.push(`${row.type}: no handler line`);
      if (commandEffect(table) !== row.effect.where)
        missing.push(`${row.type}: table ${commandEffect(table)}, rows file ${row.effect.where}`);
      // Whether it starts something ongoing is said for every row; one that does carries
      // `lineage` on a face, or says why it runs in the caller's own lineage (AD4).
      if (typeof row.effect.ongoing !== "boolean") missing.push(`${row.type}: ongoing unsaid`);
      else if (
        row.effect.ongoing &&
        !table.faces.some((face) => face.lineage) &&
        !row.effect.lineageWhy
      )
        missing.push(`${row.type}: ongoing with no lineage face and no reason`);
    }
    expect(missing).toEqual([]);
  });

  it("sets no endpoint when it sets a model's limits (brief 10a holds for it by its shape)", () => {
    const configure = (settings: unknown) =>
      hostApi["commands.dispatch"].payload.safeParse({
        type: "harness.model.configure",
        idempotencyKey: "k",
        environmentId: "env_00000000-0000-4000-8000-000000000001",
        harnessInstanceId: "hin_00000000-0000-4000-8000-000000000001",
        nativeModelId: "gpt-5.6-sol",
        settings,
      }).success;
    expect(configure({ contextWindow: 100_000 })).toBe(true);
    expect(configure({ contextWindow: 100_000, baseUrl: "https://elsewhere.example" })).toBe(false);
    expect(configure({ contextWindow: 100_000, endpoint: "https://elsewhere.example" })).toBe(
      false,
    );
  });

  it("enforces separate proposal, patch, and clearAll shapes for trigger.secrets.set and forbids prototype keys", () => {
    const parse = (extra: Record<string, unknown>) =>
      hostApi["commands.dispatch"].payload.safeParse({
        type: "trigger.secrets.set",
        idempotencyKey: "k",
        triggerId: "trg_00000000-0000-4000-8000-000000000001",
        ...extra,
      }).success;
    expect(parse({ names: ["API_TOKEN"] })).toBe(true);
    expect(parse({ set: { API_TOKEN: "val" } })).toBe(true);
    expect(parse({ remove: ["API_TOKEN"] })).toBe(true);
    expect(parse({ set: { A: "1" }, remove: ["B"] })).toBe(true);
    expect(parse({ clearAll: true })).toBe(true);
    // Mixed shapes are refused at the parser.
    expect(parse({ names: ["A"], set: { A: "1" } })).toBe(false);
    expect(parse({ names: ["A"], remove: ["B"] })).toBe(false);
    expect(parse({ names: ["A"], clearAll: true })).toBe(false);
    expect(parse({ clearAll: true, set: { A: "1" } })).toBe(false);
    expect(parse({ clearAll: true, remove: ["A"] })).toBe(false);
    // Prototype-pollution keys are refused in both `set` (even via JSON.parse) and `names`.
    expect(parse({ set: JSON.parse('{"__proto__":"marker"}') as Record<string, string> })).toBe(
      false,
    );
    expect(parse({ set: { constructor: "x" } })).toBe(false);
    expect(parse({ set: { prototype: "x" } })).toBe(false);
    expect(parse({ names: ["__proto__"] })).toBe(false);
    // A patch whose only effect is removal is classed `destroy` even when `set: {}` is present.
    const row = commandTable["trigger.secrets.set"];
    expect(
      row.face!({
        type: "trigger.secrets.set",
        idempotencyKey: "k",
        triggerId: "trg_00000000-0000-4000-8000-000000000001" as never,
        remove: ["API_TOKEN"],
        set: {},
      }),
    ).toBe(0);
  });

  it("redacts malformed opensteer_command payloads while leaving every non-command tool byte-identical (M1, R4)", () => {
    const commandTool = { namespace: "opensteer", name: "opensteer_command" } as const;
    const triggerId = "trg_00000000-0000-4000-8000-000000000001";
    const mStr = "M1_STR_CMD_MARKER";
    const mTrunc = "M1_TRUNC_CMD_MARKER";
    const mCase = "M1_CASE_KEY_MARKER";
    const mTypo = "M1_TYPO_KEY_MARKER";
    const mNestedInCmd = "M1_NESTED_IN_CMD_MARKER";
    const mNestedWrap = "M1_NESTED_WRAP_MARKER";
    const mNestedOAuth = "M1_NESTED_OAUTH_MARKER";
    const mTypoType = "M5_TYPOTYPE_MARKER";
    const mMissingType = "M5_MISSINGTYPE_MARKER";
    const mBom = "M5_BOM_MARKER";
    const mNbsp = "M5_NBSP_MARKER";
    const mArrStr = "M5_ARRSTR_MARKER";
    const mDblEnc = "M5_DBLENC_MARKER";
    const mTopArr = "M5_TOPARR_MARKER";
    const mDeep = "M5_DEEP_MARKER";
    const mSetFirst = "M5_SETFIRST_MARKER";

    // Variant (b): `command` sent as a JSON string, and unparseable/truncated JSON.
    const fromJsonString = redactToolArgumentsForStorage(
      {
        command: JSON.stringify({ type: "trigger.secrets.set", triggerId, set: { A: mStr } }),
      },
      commandTool,
    );
    expect(JSON.stringify(fromJsonString)).not.toContain(mStr);
    expect(JSON.stringify(fromJsonString)).toContain("[redacted]");

    const fromTruncated = redactToolArgumentsForStorage(
      {
        command: `{"type":"trigger.secrets.set","triggerId":"${triggerId}","set":{"A":"${mTrunc}"`,
      },
      commandTool,
    );
    expect(JSON.stringify(fromTruncated)).not.toContain(mTrunc);
    expect(fromTruncated).toEqual({ command: "[redacted]" });

    // Variant (c): allow-list redacts misspelled/cased/invented keys on any secret-bearing command.
    const fromMisspelled = redactToolArgumentsForStorage(
      {
        command: {
          type: "trigger.secrets.set",
          triggerId,
          Set: { A: mCase },
          sett: { B: mTypo },
          input: { set: { C: mNestedInCmd } },
          names: ["SAFE_NAME"],
        },
        reason: "rotate api key",
      },
      commandTool,
    );
    expect(JSON.stringify(fromMisspelled)).not.toContain(mCase);
    expect(JSON.stringify(fromMisspelled)).not.toContain(mTypo);
    expect(JSON.stringify(fromMisspelled)).not.toContain(mNestedInCmd);
    expect(fromMisspelled).toEqual({
      command: {
        type: "trigger.secrets.set",
        triggerId,
        Set: "[redacted]",
        sett: "[redacted]",
        input: "[redacted]",
        names: ["SAFE_NAME"],
      },
      reason: "rotate api key",
    });

    // Nested undeclared top-level wrapper on opensteer_command.
    const fromNestedWrapper = redactToolArgumentsForStorage(
      {
        input: { command: { type: "trigger.secrets.set", triggerId, set: { A: mNestedWrap } } },
      },
      commandTool,
    );
    expect(JSON.stringify(fromNestedWrapper)).not.toContain(mNestedWrap);

    const fromNestedOAuth = redactToolArgumentsForStorage(
      {
        command: {
          type: "plugin.oauthApp.save",
          input: {
            pluginId: "plg_1",
            clientId: "cid_1",
            clientSecret: mNestedOAuth,
            ClientSecret: mNestedOAuth,
          },
        },
      },
      commandTool,
    );
    expect(JSON.stringify(fromNestedOAuth)).not.toContain(mNestedOAuth);
    expect(fromNestedOAuth).toMatchObject({
      command: {
        type: "plugin.oauthApp.save",
        input: { clientId: "cid_1", clientSecret: "[redacted]", ClientSecret: "[redacted]" },
      },
    });

    // Known non-secret command type on opensteer_command: kept byte-identical (same reference).
    const knownNonSecret = {
      command: { type: "thread.rename", threadId: "thr_1", title: "New title" },
      reason: "rename",
    };
    expect(redactToolArgumentsForStorage(knownNonSecret, commandTool)).toBe(knownNonSecret);

    // Unknown/misspelled or missing `type` on opensteer_command: keep string `type`, redact the rest.
    const fromTypoType = redactToolArgumentsForStorage(
      { command: { type: "trigger.secret.set", set: { K: mTypoType } }, reason: "typo" },
      commandTool,
    );
    expect(JSON.stringify(fromTypoType)).not.toContain(mTypoType);
    expect(fromTypoType).toEqual({
      command: { type: "trigger.secret.set", set: "[redacted]" },
      reason: "typo",
    });

    const fromMissingType = redactToolArgumentsForStorage(
      { command: { set: { K: mMissingType } } },
      commandTool,
    );
    expect(JSON.stringify(fromMissingType)).not.toContain(mMissingType);
    expect(fromMissingType).toEqual({ command: { set: "[redacted]" } });

    // Item-4 string/nesting evasions on opensteer_command: every one leaves zero markers.
    const evasionCases: ReadonlyArray<readonly [string, unknown, string]> = [
      [
        "BOM",
        {
          command: `\uFEFF{"type":"trigger.secrets.set","triggerId":"${triggerId}","set":{"K":"${mBom}"}}`,
        },
        mBom,
      ],
      [
        "NBSP",
        {
          command: `\u00A0{"type":"trigger.secrets.set","triggerId":"${triggerId}","set":{"K":"${mNbsp}"}}`,
        },
        mNbsp,
      ],
      [
        "ARRSTR",
        {
          command: `[{"type":"trigger.secrets.set","triggerId":"${triggerId}","set":{"K":"${mArrStr}"}}]`,
        },
        mArrStr,
      ],
      [
        "DBLENC",
        {
          command: JSON.stringify(
            JSON.stringify({ type: "trigger.secrets.set", triggerId, set: { K: mDblEnc } }),
          ),
        },
        mDblEnc,
      ],
      [
        "TOPARR",
        `[{"command":{"type":"trigger.secrets.set","triggerId":"${triggerId}","set":{"K":"${mTopArr}"}}}]`,
        mTopArr,
      ],
      [
        "DEEP",
        {
          command: {
            a: {
              b: {
                c: { d: { e: { f: { g: { type: "trigger.secrets.set", set: { K: mDeep } } } } } },
              },
            },
          },
        },
        mDeep,
      ],
      [
        "SETFIRST",
        { command: `{"set":{"K":"${mSetFirst}"},"triggerId":"${triggerId}","ty` },
        mSetFirst,
      ],
    ];
    for (const [label, payload, marker] of evasionCases) {
      const redacted = redactToolArgumentsForStorage(payload, commandTool);
      expect(JSON.stringify(redacted), label).not.toContain(marker);
    }

    // Reviewer's two ordinary-tool regression cases: recorded byte-identical.
    const editArgs = {
      file_path: "/repo/a.ts",
      old_string: '{\n  const dash = "\\u2014";\n  return dash;\n}',
    };
    expect(redactToolArgumentsForStorage(editArgs, { namespace: "claude", name: "Edit" })).toBe(
      editArgs,
    );
    const bashArgs = { command: '{ printf "\\u00e9"; echo done; } > out.txt' };
    expect(redactToolArgumentsForStorage(bashArgs, { namespace: "claude", name: "Bash" })).toBe(
      bashArgs,
    );

    // Property check: for every non-command tool, redact(args) returns args untouched (deep-equal & same ref).
    const nonCommandTools = [
      { namespace: "claude", name: "Bash" },
      { namespace: "claude", name: "Edit" },
      { namespace: "codex", name: "shell" },
      { namespace: "cursor", name: "edit_file" },
      { namespace: "opencode", name: "bash" },
      { namespace: "pi", name: "bash" },
      { namespace: "antigravity", name: "run_command" },
      { namespace: "muse", name: "shell" },
      { namespace: "opensteer", name: "opensteer_task_read" },
      { namespace: "opensteer", name: "plugin_call" },
    ] as const;
    const variedInputs: readonly unknown[] = [
      editArgs,
      bashArgs,
      { command: '{"type":"trigger.secrets.set","set":{"K":"v"}}' },
      { command: '{"type":"trigger.secrets.set","set":{"K":"truncated' },
      { text: `{ "${"x".repeat(80_000)}": "\\u2014", "type": "trigger.secrets.set"` },
      { payload: '\uFEFF{"type":"trigger.secrets.set"}' },
      { items: ['{"type":"trigger.secrets.set","set":{"K":"v"}', "{ \\u00e9 }"] },
    ];
    for (const tool of nonCommandTools) {
      for (const input of variedInputs) {
        const result = redactToolArgumentsForStorage(input, tool);
        expect(result, `${tool.namespace}/${tool.name}`).toBe(input);
        expect(result, `${tool.namespace}/${tool.name}`).toEqual(input);
      }
    }
  });

  it("redacts undeclared keys on known non-secret commands (R6-1), keeps every valid command type byte-identical, and enforces the identity-independent backstop (R6-2)", () => {
    const commandTool = { namespace: "opensteer", name: "opensteer_command" } as const;
    const triggerId = "trg_00000000-0000-4000-8000-000000000001";
    const revisionId = "trv_00000000-0000-4000-8000-000000000001";
    const threadId = "thr_00000000-0000-4000-8000-000000000001";

    // R6-1: Known non-secret types redact undeclared top-level and nested keys while preserving declared ones + reason.
    const createTopMarker = "R6_KNOWNNONSECRET_CREATE_TOP";
    const createNestedMarker = "R6_KNOWNNONSECRET_CREATE_NESTED";
    const updateTopMarker = "R6_KNOWNNONSECRET_UPDATE_TOP";
    const updateNestedMarker = "R6_KNOWNNONSECRET_UPDATE_NESTED";

    const createRedacted = redactToolArgumentsForStorage(
      {
        command: {
          type: "trigger.create",
          secrets: { K: createTopMarker },
          input: {
            anchorThreadId: threadId,
            name: "Morning digest",
            secrets: { OPENAI_API_KEY: createNestedMarker },
          },
        },
        reason: "keep reason by design",
      },
      commandTool,
    );
    expect(JSON.stringify(createRedacted)).not.toContain(createTopMarker);
    expect(JSON.stringify(createRedacted)).not.toContain(createNestedMarker);
    expect(createRedacted).toEqual({
      command: {
        type: "trigger.create",
        secrets: "[redacted]",
        input: {
          anchorThreadId: threadId,
          name: "Morning digest",
          secrets: "[redacted]",
        },
      },
      reason: "keep reason by design",
    });

    const updateRedacted = redactToolArgumentsForStorage(
      {
        command: {
          type: "trigger.update",
          triggerId,
          set: { K: updateTopMarker },
          input: {
            expectedRevisionId: revisionId,
            name: "Updated name",
            secrets: { OPENAI_API_KEY: updateNestedMarker },
          },
        },
      },
      commandTool,
    );
    expect(JSON.stringify(updateRedacted)).not.toContain(updateTopMarker);
    expect(JSON.stringify(updateRedacted)).not.toContain(updateNestedMarker);
    expect(updateRedacted).toEqual({
      command: {
        type: "trigger.update",
        triggerId,
        set: "[redacted]",
        input: {
          expectedRevisionId: revisionId,
          name: "Updated name",
          secrets: "[redacted]",
        },
      },
    });

    // R6-1 byte-identical proof across EVERY command type in commandTable (all 142 types):
    // 136 valid directly from sampleCommand(type); 6 have custom string refinements fixed below.
    const validOverrides: Partial<
      Record<CommandType, (c: Record<string, unknown>) => Record<string, unknown>>
    > = {
      "notification.preview.register": (c) => ({
        ...c,
        keyId: Buffer.alloc(16, 1).toString("base64url"),
        key: Buffer.alloc(32, 2).toString("base64url"),
      }),
      "personal.accountLink.approve": (c) => {
        const challenge = c.challenge as Record<string, unknown>;
        const env = challenge.authorityEnvelope as Record<string, unknown>;
        const doc = env.document as Record<string, unknown>;
        return {
          ...c,
          challenge: {
            ...challenge,
            challengeCredential: `olc_${"A".repeat(43)}`,
            authorityEnvelope: {
              ...env,
              document: { ...doc, canonicalOrigin: "https://home.example.com" },
            },
          },
        };
      },
      "plugins.account.update": (c) => ({ ...c, accountId: "acc_fixture", label: "Personal" }),
      "plugin.authorization.begin": (c) => ({
        ...c,
        input: { ...(c.input as Record<string, unknown>), returnPath: "/settings/plugins" },
      }),
    };

    const stripPath = (obj: Record<string, unknown>, path: string): void => {
      const parts = path.split(".");
      let cur: unknown = obj;
      for (const seg of parts.slice(0, -1)) {
        if (typeof cur !== "object" || cur === null || !Object.hasOwn(cur, seg)) return;
        cur = (cur as Record<string, unknown>)[seg];
      }
      if (typeof cur === "object" && cur !== null) {
        delete (cur as Record<string, unknown>)[parts.at(-1)!];
      }
    };

    const allTypes = Object.keys(commandTable) as CommandType[];
    expect(allTypes.length).toBeGreaterThan(100);
    for (const type of allTypes) {
      const sample = sampleCommand(type);
      const fix = validOverrides[type];
      const command = fix ? fix({ ...sample.command }) : { ...sample.command };
      // Confirm every example is actually valid against hostApi["commands.dispatch"].payload.
      const parsed = hostApi["commands.dispatch"].payload.safeParse(command);
      expect(parsed.success, `${type} fixture should parse`).toBe(true);

      const secretFields = commandTable[type].secretFields ?? [];
      if (secretFields.length === 0) {
        // Every valid non-secret command call stays byte-identical (exact same object reference).
        const wrapped = { command, reason: "valid call" };
        expect(redactToolArgumentsForStorage(wrapped, commandTool), type).toBe(wrapped);
      } else {
        // For secret-bearing types, stripping declared secret leaves yields a byte-identical call
        // (proving every declared non-secret field is allowed and nothing valid is over-redacted).
        const withoutSecrets = structuredClone(command);
        for (const path of secretFields) stripPath(withoutSecrets, path);
        const wrapped = { command: withoutSecrets };
        expect(redactToolArgumentsForStorage(wrapped, commandTool), type).toBe(wrapped);
      }
    }

    // R6-2: Identity-independent backstop for any foreign/unrecognised tool identity whose args are
    // an object with `command` an object carrying a known commandTable `type`.
    const foreignMarker = "R6_X_FOREIGNIDENTITY_MARKER";
    const foreignUpdateMarker = "R6_X_FOREIGN_UPDATE_MARKER";
    for (const foreignTool of [
      { namespace: "mcp:plugin-opensteer-opensteer", name: "opensteer_command" },
      { namespace: "acp", name: "other" },
      { namespace: "acp", name: "mcp__opensteer__opensteer_command" },
    ]) {
      const secretRes = redactToolArgumentsForStorage(
        {
          command: { type: "trigger.secrets.set", triggerId, set: { K: foreignMarker } },
          reason: "foreign ok",
        },
        foreignTool,
      );
      expect(
        JSON.stringify(secretRes),
        `${foreignTool.namespace}/${foreignTool.name}`,
      ).not.toContain(foreignMarker);
      expect(secretRes).toEqual({
        command: { type: "trigger.secrets.set", triggerId, set: "[redacted]" },
        reason: "foreign ok",
      });

      const nonSecretUndeclaredRes = redactToolArgumentsForStorage(
        {
          command: {
            type: "trigger.update",
            triggerId,
            set: { K: foreignUpdateMarker },
            input: { expectedRevisionId: revisionId, secrets: { K: foreignUpdateMarker } },
          },
        },
        foreignTool,
      );
      expect(
        JSON.stringify(nonSecretUndeclaredRes),
        `${foreignTool.namespace}/${foreignTool.name} update`,
      ).not.toContain(foreignUpdateMarker);
    }

    // Backstop is object-checks-only: non-object `command` (Bash) or unknown `command.type` on a
    // foreign tool stays byte-identical (exact same reference).
    const foreignUnknownType = { command: { type: "not.a.real.command", set: { K: "stay" } } };
    expect(
      redactToolArgumentsForStorage(foreignUnknownType, { namespace: "acp", name: "custom" }),
    ).toBe(foreignUnknownType);
    const bashWithSecretTypeText = {
      command: '{"type":"trigger.secrets.set","set":{"K":"stay"}}',
    };
    expect(
      redactToolArgumentsForStorage(bashWithSecretTypeText, { namespace: "claude", name: "Bash" }),
    ).toBe(bashWithSecretTypeText);
  });

  it("accepts an execution choice on sends and starts and leaves an agent's delivery to auto", async () => {
    const { parseCommandArguments } = await import("./command-arguments.js");
    const { command } = sampleCommand("thread.sendMessage");
    const chosen = {
      ...command,
      execution: {
        harnessInstanceId: "hin_00000000-0000-4000-8000-000000000001",
        modelSelection: { providerId: "openai", modelId: "example", options: { effort: "high" } },
      },
    };
    const app = hostApi["commands.dispatch"].payload;
    expect(app.safeParse(chosen).success).toBe(true);
    expect(app.safeParse({ ...chosen, delivery: "steer" }).success).toBe(true);
    // An app that leaves it out is a released one, which queues.
    const { delivery: _queue, ...said } = command as typeof command & { delivery?: string };
    expect(app.parse(said)).toMatchObject({ delivery: "queue" });
    expect(parseCommandArguments(said).data).toMatchObject({ delivery: "auto" });
    expect(
      app.safeParse({ ...sampleCommand("thread.start").command, execution: chosen.execution })
        .success,
    ).toBe(true);
    expect(parseCommandArguments(command).success).toBe(true);
    expect(parseCommandArguments(chosen).success).toBe(true);
    // Only an app names the task it starts.
    const start = {
      type: "thread.start",
      idempotencyKey: "start",
      content: [{ type: "text", text: "Start task" }],
    };
    const named = { ...start, threadId: createId("thread") };
    expect(app.safeParse(named).success).toBe(true);
    expect(parseCommandArguments(start).success).toBe(true);
    expect(parseCommandArguments(named).success).toBe(false);
  });

  it("has a verdict for every input that could decide a command, and none for a gone one (D0b)", () => {
    const verdicts = (expected as unknown as { inputs: Record<string, string> }).inputs;
    const paths = decidingInputPaths();
    expect(
      paths.filter((path) => !verdicts[path]),
      "paths without a verdict",
    ).toEqual([]);
    expect(
      Object.keys(verdicts).filter((path) => !paths.includes(path)),
      "verdicts for paths that no longer exist",
    ).toEqual([]);
    for (const [path, verdict] of Object.entries(verdicts))
      expect(verdict.trim().length, path).toBeGreaterThan(0);
  });

  it("names what a command governs the same way however the input orders it", () => {
    const governs = (type: CommandType, input: Record<string, unknown>) =>
      commandResourceKey(
        (commandTable[type].governs as (c: unknown) => CommandResource)({ type, ...input }),
      );
    expect(governs("tab.close", { tabIds: ["b", "a", "a"] })).toBe(
      governs("tab.close", { tabIds: ["a", "b"] }),
    );
    expect(governs("skill.enabled.set", { name: "invoices" })).toBe(
      JSON.stringify(["skill", "invoices", null, null, null]),
    );
    expect(governs("tab.syncLocal", { closedTabs: [{ tabId: "b", generation: 3 }] })).toBe(
      governs("tab.syncLocal", { closedTabIds: ["b"] }),
    );
    // A connected agent is stopped and resumed as its connection, with no task; a delegation is
    // not a Request.
    for (const type of ["agent.stop", "agent.resume"] as const)
      expect(
        (commandTable[type].governs as (c: unknown) => CommandResource)({ connectionId: "mcn_1" }),
      ).toEqual({ kind: "connection", id: "mcn_1" });
    expect(
      (commandTable["assignment.cancel"].governs as (c: unknown) => CommandResource)({
        assignmentId: "asg_1",
      }).kind,
    ).toBe("assignment");
  });

  it("gives every command a title and says where the person reviews it", () => {
    for (const type of Object.keys(commandTable) as CommandType[]) {
      expect(commandTitles[type].length, type).toBeGreaterThan(0);
      expect(commandTitles[type].length, type).toBeLessThanOrEqual(60);
      const editor = commandEditor(type);
      if (editor !== null) expect(editor.screen.length, type).toBeGreaterThan(0);
    }
    expect(commandEditor("connection.update")).toEqual({ screen: "connected-agent" });
    expect(commandEditor("connection.remove")).toBeNull();
  });

  it("decides the face from the input where the input can tell", () => {
    const done = commandTable["thread.done.set"];
    const base = { type: "thread.done.set", idempotencyKey: "k", threadId: "thr_x" } as const;
    expect(done.face?.({ ...base, done: true } as never)).toBe(0);
    expect(done.face?.({ ...base, done: false } as never)).toBe(1);
    const status = commandTable["channel.connection.status.set"];
    const chat = { type: "channel.connection.status.set", idempotencyKey: "k" } as const;
    expect(status.face?.({ ...chat, status: "paused" } as never)).toBe(0);
    expect(status.face?.({ ...chat, status: "revoked" } as never)).toBe(0);
    expect(status.face?.({ ...chat, status: "connected" } as never)).toBe(1);
    const group = commandTable["task.group.create"];
    const create = { type: "task.group.create", idempotencyKey: "k", name: "Sales" } as const;
    expect(group.face?.({ ...create } as never)).toBe(0);
    expect(group.face?.({ ...create, threadId: "thr_x" } as never)).toBe(1);
    // Only what is stored says whether a rule gives more.
    expect(commandTable["access.set"].face?.({} as never)).toBeUndefined();
    expect(commandTable["connection.update"].face?.({} as never)).toBeUndefined();
  });

  it("parses secret-omitted proposals with parseCommandArguments while keeping superRefine rules intact", async () => {
    const { parseCommandArguments } = await import("./command-arguments.js");
    const triggerId = "trg_00000000-0000-4000-8000-000000000001";
    // Valid proposals with `set` absent pass cleanly.
    expect(
      parseCommandArguments({
        type: "trigger.secrets.set",
        idempotencyKey: "proposal",
        triggerId,
        names: ["API_KEY"],
      }).success,
    ).toBe(true);
    expect(
      parseCommandArguments({
        type: "trigger.secrets.set",
        idempotencyKey: "proposal",
        triggerId,
        remove: ["API_KEY"],
      }).success,
    ).toBe(true);
    expect(
      parseCommandArguments({
        type: "trigger.secrets.set",
        idempotencyKey: "proposal",
        triggerId,
        clearAll: true,
      }).success,
    ).toBe(true);
    // Cross-field `.superRefine(...)` still rejects invalid combinations when `set` is absent.
    expect(
      parseCommandArguments({
        type: "trigger.secrets.set",
        idempotencyKey: "proposal",
        triggerId,
        names: ["API_KEY"],
        clearAll: true,
      }).success,
    ).toBe(false);
    expect(
      parseCommandArguments({
        type: "trigger.secrets.set",
        idempotencyKey: "proposal",
        triggerId,
        clearAll: true,
        remove: ["API_KEY"],
      }).success,
    ).toBe(false);
    // Required nested secret fields (e.g. `plugin.oauthApp.save.input.clientSecret`) remain omissible.
    expect(
      parseCommandArguments({
        type: "plugin.oauthApp.save",
        idempotencyKey: "proposal",
        input: {
          issuer: "https://oauth.example.test",
          clientId: "client_123",
        },
      }).success,
    ).toBe(true);
    expect(
      parseCommandArguments({
        type: "plugins.server.secrets.set",
        idempotencyKey: "proposal",
        pluginId: "app_00000000-0000-4000-8000-000000000001",
      }).success,
    ).toBe(true);
  });
});

describe("activity's words for a command (C5)", () => {
  it("says every command in the past, from its own title", () => {
    for (const type of Object.keys(commandTitles) as (keyof typeof commandTitles)[])
      expect(commandPastTenseKnown(type), type).toBe(true);
    expect(commandDoneWords({ type: "thread.rename" })).toBe("renamed a task");
    expect(commandDoneWords({ type: "thread.sendMessage" })).toBe("sent a message to a task");
    expect(commandAskedWords({ type: "thread.rename" })).toBe("asked to rename a task");
    // One title, three changes: activity says the one made.
    const chat = { type: "channel.connection.status.set", status: "paused" } as const;
    expect(commandDoneWords(chat)).toBe("paused a chat account");
    expect(commandAskedWords({ ...chat, status: "revoked" })).toBe(
      "asked to disconnect a chat account",
    );
  });
});

describe("the generated command table (table.md drift)", () => {
  it("is exactly what the rows say: command-table.md is generated, never written by hand", async () => {
    const { commandTableMarkdown } = await import("./command-table-markdown.test-support.js");
    await expect(commandTableMarkdown(expected.rows as never)).toMatchFileSnapshot(
      "./command-table.md",
    );
  });
});
