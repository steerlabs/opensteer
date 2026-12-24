import { toolsFor } from "@opensteer/agent-tools";
import { discover } from "@opensteer/agent-tools/discover";
import { connectionStateAreas, stateAreas } from "@opensteer/agent-tools/tools";
import { AgentGrantSchema, createId, type AgentGrant } from "@opensteer/core";
import { commandRow, commandTable, type CommandType } from "@opensteer/protocol/command-table";
import { appCommandVariants, parseCommandArguments } from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import { commandInputSchemas, commandInputSources, commandListed } from "./command-input.js";

const profile = { kind: "browser-profile", profileId: createId("browserProfile") };
const device = { kind: "device", deviceId: createId("device") };
const plugin = {
  kind: "plugin",
  target: { kind: "installed", pluginId: "plg_9ff5456a-1a0a-4f3a-8624-ad2e56604518" },
  access: "read-write",
};
const selected = (tasks: boolean, ...resources: unknown[]) =>
  AgentGrantSchema.parse({ scope: "selected", tasks, resources });
const grants: (AgentGrant | null)[] = [
  null,
  { scope: "everything" },
  selected(true),
  selected(false, plugin),
  selected(false, profile),
  selected(false, device),
  selected(true, plugin, profile, device),
];
const types = Object.keys(commandTable) as CommandType[];

// Walk the actual agent-facing variants, including IDs inside a selection,
// grant or list. A source can describe a whole object to copy from a read.
function requiredIds(input: unknown, prefix = "", ids = new Set<string>()) {
  if (!input || typeof input !== "object") return ids;
  const schema = input as Record<string, unknown>;
  for (const combiner of ["allOf", "anyOf", "oneOf"]) {
    const variants = schema[combiner];
    if (Array.isArray(variants)) for (const variant of variants) requiredIds(variant, prefix, ids);
  }
  if (schema.items) requiredIds(schema.items, prefix, ids);
  if (!Array.isArray(schema.required)) return ids;
  const properties = schema.properties as Record<string, unknown> | undefined;
  for (const name of schema.required) {
    const path = prefix + name;
    if (/(?:Ids?|Version|Revision|Digest|^revision|^id)$/u.test(name)) ids.add(path);
    requiredIds(properties?.[name], path + ".", ids);
  }
  return ids;
}

describe("the input sources offered with a command", () => {
  it("limits publishing to staging and binds review to the selection, without changing app inputs", () => {
    const publish = { type: "ui.publish", platform: "web", path: "build", idempotencyKey: "stage" };
    const review = {
      type: "ui.activate",
      platform: "web",
      buildId: null,
      idempotencyKey: "review",
    };
    const app = (command: { type: string } & Record<string, unknown>) =>
      parseCommandArguments(command, { variants: appCommandVariants(command.type) }).success;
    expect(app({ ...publish, activate: true })).toBe(true);
    expect(app(review)).toBe(true);
    expect(parseCommandArguments(publish).success).toBe(true);
    expect(parseCommandArguments({ ...publish, activate: false }).success).toBe(true);
    expect(parseCommandArguments({ ...publish, activate: true }).success).toBe(false);
    expect(commandInputSchemas("ui.publish")[0]).toMatchObject({
      properties: { activate: { const: false } },
    });
    expect(parseCommandArguments(review).success).toBe(false);
    const exact = { ...review, expectedActiveBuildId: "uib_00000000-0000-4000-8000-000000000001" };
    expect(parseCommandArguments(exact).success).toBe(true);
    expect(parseCommandArguments({ ...exact, confirmation: true }).success).toBe(false);
    expect(commandInputSchemas("ui.activate")[0]).toMatchObject({
      required: expect.arrayContaining(["buildId", "platform", "expectedActiveBuildId"]),
      additionalProperties: false,
    });
  });

  it("only accepts text on a direct agent send and retains the person's attachment schema", () => {
    const message = {
      type: "thread.sendMessage",
      threadId: createId("thread"),
      idempotencyKey: "test-message",
      content: [{ type: "text", text: "Hello" }],
    };
    expect(parseCommandArguments(message).success).toBe(true);
    expect(
      parseCommandArguments({ ...message, delivery: "steer", freshContext: true }).success,
    ).toBe(false);
    const attachment = {
      ...message,
      content: [
        {
          type: "artifact",
          artifactId: "example",
          name: "example.txt",
          mediaType: "text/plain",
        },
      ],
    };
    expect(parseCommandArguments(attachment).success).toBe(false);
    expect(
      parseCommandArguments(attachment, { variants: appCommandVariants(message.type) }).success,
    ).toBe(true);
    expect(JSON.stringify(commandInputSchemas("thread.sendMessage"))).not.toMatch(
      /artifactId|machineId|sessionId/,
    );
  });
  it("names the right resource for similar-looking IDs", () => {
    const holder = { scope: null, grant: null, mode: "full-access" } as const;
    const sources = (type: CommandType) =>
      commandInputSources(type, commandInputSchemas(type), holder, "run");
    expect(sources("device.exit.enable").expectedRevision).toContain("or 0 if absent");
    expect(sources("browser.exit.set")).toMatchObject({
      browserId: "opensteer_state devices → browserExit.browserId",
      expectedVersion: "opensteer_state devices → browserExit.version",
      "setting.deviceId": expect.stringContaining("browserExit.devices[].deviceId"),
      "setting.revision": expect.stringContaining("browserExit.devices[].revision"),
      applyNow: expect.stringContaining("restartRequired"),
    });
    expect(commandListed("device.exit.disable", holder, "run")).toBe(false);
    expect(sources("skill.enabled.set").expectedRevision).toBe(
      "opensteer_state settings → skills[].revision",
    );
    expect(sources("request.respond").requestId).toBe(
      "opensteer_state requests → requests[].request.id",
    );
    expect(sources("trigger.update")["input.expectedRevisionId"]).toBe(
      "opensteer_automation_read → revision.id",
    );
    expect(sources("trigger.create")["input.anchorThreadId"]).toContain("opensteer_task_list");
    expect(commandListed("personal.accountLink.approve", holder, "run")).toBe(false);
    expect(commandListed("personal.accountLink.complete", holder, "run")).toBe(false);
    expect(commandListed("personal.accountLink.resume", holder, "run")).toBe(true);
    expect(commandInputSchemas("personal.accountLink.unlink")[0]!.properties).not.toHaveProperty(
      "step",
    );
    for (const type of ["browser.sign-in.respond", "browser.password-sign-in.respond"] as const)
      expect(commandListed(type, holder, "run")).toBe(false);
    expect(commandListed("request.respond", holder, "run")).toBe(true);
    expect(
      commandListed(
        "request.respond",
        { ...holder, scope: "everything", grant: { scope: "everything" } },
        "connection",
      ),
    ).toBe(false);
    expect(commandListed("connection.authorize", holder, "run")).toBe(false);
    expect(commandListed("plugin.authorization.cancel", holder, "run")).toBe(false);
  });
  it("has a source for required IDs and only suggests reads this caller is offered", () => {
    const gaps = new Set<string>();
    const discovered = discover.output.shape.item.unwrap().shape;
    for (const grant of grants)
      for (const kind of ["run", "program", "connection"] as const)
        for (const mode of ["full-access", "auto", "approval-required"] as const) {
          if (!grant && kind === "connection") continue;
          const runId = createId("run");
          const holder = {
            scope: grant?.scope ?? null,
            grant,
            mode,
            execution: {
              subject:
                kind === "connection"
                  ? { kind: "connection", agentConnectionId: "conn_1" }
                  : {
                      kind: "binding",
                      bindingId: kind === "program" ? "trigger:t1" : `run:${runId}`,
                    },
            } as import("@opensteer/database").ExecutionAuthority,
          };
          const offered = new Set<string>(
            toolsFor({ kind, accessMode: mode, ...(grant ? { grant } : {}) }).map((t) => t.name),
          );
          if (!offered.has("opensteer_commands")) continue;
          expect(commandListed("ui.activate", holder, kind)).toBe(
            kind !== "program" && grant?.scope !== "selected",
          );
          if (offered.has("opensteer_command"))
            expect(offered.has("opensteer_request_read")).toBe(true);
          const areas: readonly string[] = grant ? connectionStateAreas(grant) : stateAreas;
          for (const type of types) {
            if (!commandListed(type, holder, kind)) continue;
            const schemas = commandInputSchemas(type, [], grant?.scope === "selected");
            const sources = commandInputSources(type, schemas, holder, kind);
            for (const schema of schemas)
              for (const id of requiredIds(schema)) {
                if (
                  !Object.keys(sources).some((field) => id === field || id.startsWith(field + "."))
                )
                  gaps.add(type + "." + id);
              }
            const next = commandRow(type).personProposal?.next ?? "";
            for (const [field, source] of Object.entries({ ...sources, next })) {
              for (const [read] of source.matchAll(
                /\b(?:opensteer_\w+|discover|computer_\w+|plugin_resources|browser_profile_list|tab_list)\b/gu,
              )) {
                if (!offered.has(read))
                  gaps.add([kind, mode, grant?.scope ?? "owner", type, field, read].join(" "));
              }
              const [, shown] = /^discover .*\bitem\.(\w+)/u.exec(source) ?? [];
              if (shown && !(shown in discovered)) gaps.add([type, field, source].join(" "));
              for (const [, area] of source.matchAll(/opensteer_state ([a-z-]+)/gu)) {
                if (area && !areas.includes(area))
                  gaps.add([kind, mode, grant?.scope ?? "owner", type, field, area].join(" "));
              }
            }
          }
        }
    expect([...gaps].sort()).toEqual([]);
  });
});
