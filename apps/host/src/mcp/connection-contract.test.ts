import { agentTools, connectionDirectTools } from "@opensteer/agent-tools";
import {
  AgentGrantSchema,
  createId,
  OpensteerError,
  requestOperationCallsMaxLength,
} from "@opensteer/core";
import { grantAsHeld } from "@opensteer/database";
import { describe, expect, it } from "vitest";
import { measureMcpContext } from "../agents/agent-context-budget.test-support.js";
import { PluginServiceError } from "../plugins/plugin-service.js";
import { agentToolFailure } from "./agent-tool-failure.js";
import { macAppTarget, screenTarget } from "./device-things.test-support.js";

const full = { scope: "everything" } as const;
const profile = { kind: "browser-profile", profileId: createId("browserProfile") };
const phone = { ...screenTarget(createId("device")), access: "read-write" };
const mac = {
  ...macAppTarget(createId("device"), "com.apple.Notes", "Notes"),
  access: "read-write",
};
const plugin = {
  kind: "plugin",
  target: { kind: "installed", pluginId: "plg_9ff5456a-1a0a-4f3a-8624-ad2e56604518" },
  access: "read-write",
};
const selected = (tasks: boolean, ...resources: unknown[]) =>
  AgentGrantSchema.parse({ scope: "selected", tasks, resources });
/**
 * A grant with covering resources as the Home holds it (`grantAsHeld`): what the one statement of
 * its standing read found on each device, here written out. A device not in `live` is removed;
 * none of these hosts the Home.
 */
const macId = createId("device");
const phoneId = createId("device");
const held = (
  grant: ReturnType<typeof selected>,
  live: readonly string[],
  covered: readonly unknown[] = [],
) => grantAsHeld(grant, { devices: live, homes: [], resources: covered });
const wholeMac = { kind: "device", deviceId: macId };
const macApps = { kind: "device-apps", deviceId: macId };
const macGuest = { kind: "guest-browser", deviceId: macId };
const phoneScreen = { ...phone, deviceId: phoneId };

/** Every shape that holds a Home command lists the two command tools (A5). */
const common = [
  "opensteer_plugin_catalog",
  "opensteer_request_read",
  "ask_person",
  "show_to_person",
  "discover",
  "opensteer_commands",
  "opensteer_command",
  "opensteer_state",
];
const browser = ["browser_connect", "browser_use"];
const passwords = ["saved_login_request", "card_request"];
const plugins = ["plugin_call", "plugin_resume", "plugin_resources"];
const tasks = [
  "opensteer_task_queue",
  "opensteer_automation_list",
  "opensteer_automation_read",
  "opensteer_task_create",
  "opensteer_task_read",
  "opensteer_task_send",
  "opensteer_task_wait",
  "opensteer_task_interrupt",
];
const everything = [
  ...common,
  ...browser,
  ...passwords,
  ...plugins,
  ...tasks,
  "computer_use",
  "plugin_execute",
];

const removedNames = [
  "opensteer_ai_account_list",
  "opensteer_ai_account_update",
  "opensteer_defaults_read",
  "opensteer_defaults_update",
  "tab_list",
  "app_list",
  "computer_list",
  "computer_update",
  "computer_remove",
  "computer_apps",
  "browser_profile_list",
  "browser_profile_update",
  "browser_profile_remove",
  "plugin_search",
  "plugin_skills",
  "opensteer_plugin_resource_update",
  "plugin_describe",
  "opensteer_plugin_list",
  "opensteer_plugin_install",
  "opensteer_plugin_export",
  "opensteer_plugin_activate",
  "opensteer_plugin_remove",
  "local_server_add",
  "local_server_list",
  "local_server_remove",
  "opensteer_request_list",
  "opensteer_delegation_wait",
  "opensteer_subagent_read",
  "opensteer_task_resume",
  "opensteer_task_list",
  "opensteer_delegation_status",
  "opensteer_task_update",
  "opensteer_task_configure",
  "opensteer_automation_update",
  "opensteer_automation_control",
  "opensteer_automation_create",
  "tab_open",
  "tab_close",
  // Messaging is a connection now: these tools are gone for good.
  "opensteer_messaging_bridge_list",
  "opensteer_messaging_bridge_update",
  "opensteer_messaging_bridge_remove",
];
function unavailableMentions(
  visible: string,
  offered: ReadonlySet<string>,
  catalog: readonly string[] = [...agentTools.map(({ name }) => name), "discover"],
) {
  const knownNames = new Set([...catalog, ...removedNames]);
  const words = new Set(visible.match(/[a-z][a-z0-9]*(?:_[a-z0-9]+)*/gu) ?? []);
  return [...knownNames].filter((name) => words.has(name) && !offered.has(name));
}

it("flags a retired name even when it is absent from the offered tools", () => {
  expect(
    unavailableMentions("Use tab_list, then discover.", new Set(["discover"]), ["discover"]),
  ).toEqual(["tab_list"]);
});

describe("the connection's actual MCP listing", () => {
  const shapes: [
    string,
    ReturnType<typeof selected>,
    readonly string[],
    "approval-required" | undefined,
  ][] = [
    // The person's settings are read at Full access only, as opensteer_defaults_read was.
    ["everything", full, everything, undefined],
    ["everything supervised", full, everything, "approval-required"],
    [
      "one profile, no tasks",
      selected(false, profile),
      [...common, ...browser, ...passwords],
      undefined,
    ],
    ["phone only", selected(false, phone), [...common, "computer_use"], undefined],
    ["Mac app only", selected(false, mac), [...common, "computer_use"], undefined],
    [
      "read-write plugin",
      selected(false, plugin),
      [...common, ...plugins, "plugin_execute"],
      undefined,
    ],
    [
      "read-only plugin",
      selected(false, { ...plugin, access: "read" }),
      [...common, ...plugins],
      undefined,
    ],
    ["tasks only", selected(true), [...common, ...tasks], undefined],
    ["empty", selected(false), ["opensteer_state"], undefined],
    // Covering resources: what each holds now on its device, and nothing else.
    [
      "a whole Mac with a profile homed there",
      held(selected(false, wholeMac), [macId], [macApps, macGuest, profile]),
      [...common, ...browser, ...passwords, "computer_use"],
      undefined,
    ],
    [
      "a whole Mac with a writable plugin server",
      grantAsHeld(selected(false, wholeMac), {
        devices: [macId],
        homes: [],
        resources: [macApps, macGuest],
        serverParts: [{ pluginId: "calendar", transportId: "calendar", deviceId: macId }],
      }),
      [...common, "computer_use", ...plugins, "plugin_execute"],
      undefined,
    ],
    [
      "a whole Mac with nothing on it yet",
      held(selected(false, wholeMac), [macId], [macApps, macGuest]),
      [...common, "computer_use"],
      undefined,
    ],
    [
      "all apps on a Mac",
      held(selected(false, macApps), [macId]),
      [...common, "computer_use"],
      undefined,
    ],
    // Its own browser work is never in Guest: a Guest browser is its tasks'.
    ["a Mac's Guest browser", held(selected(false, macGuest), [macId]), [...common], undefined],
    [
      "a Mac's Guest browser, with tasks",
      held(selected(true, macGuest), [macId]),
      [...common, ...tasks],
      undefined,
    ],
    [
      "a whole phone with its screen",
      held(selected(false, { kind: "device", deviceId: phoneId }), [phoneId], [phoneScreen]),
      [...common, "computer_use"],
      undefined,
    ],
    ["a whole removed device", held(selected(false, wholeMac), []), ["opensteer_state"], undefined],
  ];
  it("lists no direct tool to an Everything connection whose consent predates direct work (B5)", async () => {
    const current = await measureMcpContext("connection", { grant: full });
    const earlier = await measureMcpContext("connection", { grant: full, consentVersion: 1 });
    const names = (tools: readonly { readonly name: string }[]) => tools.map(({ name }) => name);
    // What it is listed is what it can call: direct work is refused for that consent, so none of
    // its tools is shown; everything else it holds is.
    expect(names(earlier.tools)).toEqual(
      names(current.tools).filter((name) => !connectionDirectTools.has(name)),
    );
    expect(names(current.tools).some((name) => connectionDirectTools.has(name))).toBe(true);
    for (const name of connectionDirectTools)
      expect(earlier.instructions, name).not.toContain(name);
  });

  it.each(shapes)(
    "names only the state areas %s may read (G5)",
    async (_name, grant, _e, accessMode) => {
      const { tools } = await measureMcpContext("connection", {
        grant,
        ...(accessMode ? { accessMode } : {}),
      });
      const state = tools.find((tool) => tool.name === "opensteer_state")!;
      const areas = (state.inputSchema.properties?.area as { enum?: string[] } | undefined)?.enum;
      const selectedGrant = (grant as { scope: string }).scope === "selected";
      const apps = /"(?:device-thing|device|device-apps|guest-browser)"/u.test(
        JSON.stringify(grant),
      );
      expect(areas?.sort()).toEqual(
        [
          "connections",
          "requests",
          "activity",
          ...(selectedGrant
            ? []
            : [
                "settings",
                "engines",
                "problems",
                "usage",
                "ui",
                "sessions",
                "browser-sources",
                "remote-access",
                "view",
              ]),
          ...(!selectedGrant || apps ? ["devices"] : []),
          ...(!selectedGrant ||
          /"(?:device-thing|device|device-apps|plugin)"/u.test(JSON.stringify(grant))
            ? ["access"]
            : []),
        ].sort(),
      );
      // Its words name only those, and the connections area as this connection's own.
      expect(state.description).not.toMatch(/\bchats?\b|another agent|other AI apps/u);
      expect(state.description).toContain("connections: this connection");
      expect(state.inputSchema.properties).toMatchObject({
        connectionId: { type: "string" },
        before: { type: "string" },
      });
      expect(Object.hasOwn(state.inputSchema.properties ?? {}, "modelPage")).toBe(!selectedGrant);
      expect((state.description ?? "").includes("ui: Home source revision")).toBe(!selectedGrant);
    },
  );
  it.each(shapes)(
    "names only callable tools and supported shapes for %s",
    async (_name, grant, expected, accessMode) => {
      const { tools, instructions } = await measureMcpContext("connection", {
        grant,
        ...(accessMode ? { accessMode } : {}),
      });
      const names = new Set(tools.map(({ name }) => name));
      expect([...names].sort()).toEqual([...expected].sort());
      expect(instructions.match(/\bdiscover\b/gu) ?? []).toHaveLength(
        names.has("discover") ? 1 : 0,
      );
      const visible = JSON.stringify(tools) + instructions;
      expect(unavailableMentions(visible, names)).toEqual([]);
      expect(visible).not.toMatch(
        /opensteer:[a-z]|Browser Harness|\bfill(?:Login|Card)\s*\(|\btab\(tabId\)/u,
      );
      expect(names.has("tab_open")).toBe(false);
      expect(names.has("tab_close")).toBe(false);
      expect(names.has("plugins.call")).toBe(false);
      expect(tools.every((tool) => tool.outputSchema === undefined)).toBe(true);
      const input = (name: string) => tools.find((tool) => tool.name === name)?.inputSchema;
      const toolsWithReceiptId = tools
        .filter(({ inputSchema }) => inputSchema.properties?.operationId)
        .map(({ name }) => name);
      expect(toolsWithReceiptId.toSorted()).toEqual(
        [...connectionDirectTools]
          .filter((name) => grant.scope === "everything" || names.has(name))
          .toSorted(),
      );
      for (const name of toolsWithReceiptId) {
        expect(input(name)?.properties?.operationId, name).toEqual({ type: "string" });
        expect(input(name)?.required ?? [], name).not.toContain("operationId");
      }
      const description = (name: string) => tools.find((tool) => tool.name === name)?.description;
      if (names.has("opensteer_task_interrupt")) {
        expect(description("opensteer_task_interrupt")).toContain("Only the person can resume it.");
        expect(description("opensteer_task_send")).toContain("waits if paused");
        expect(input("opensteer_task_queue")).toMatchObject({
          properties: { action: { enum: ["list"] } },
          required: expect.arrayContaining(["action", "taskId"]),
        });
        expect(input("opensteer_task_queue")?.properties).not.toHaveProperty("messageId");
        const create = input("opensteer_task_create")?.properties;
        expect(create).not.toHaveProperty("aiAccountId");
        expect(create).not.toHaveProperty("model");
      }
      // Direct work belongs to no task: discover advertises no taskId (an older prompt's is
      // accepted and ignored).
      if (names.has("discover"))
        expect(Object.keys(input("discover")?.properties ?? {}).sort()).toEqual([
          "cursor",
          "id",
          "query",
        ]);
      const question = input("ask_person");
      if (question) {
        expect(question.properties?.questions).toMatchObject({
          minItems: 1,
          maxItems: 1,
          items: {
            additionalProperties: false,
            properties: { question: { type: "string" }, custom: { type: "boolean" } },
          },
        });
        expect(JSON.stringify(question)).not.toMatch(/multiSelect|free.text/u);
      }
      for (const name of ["saved_login_request", "card_request"])
        if (names.has(name)) expect(input(name)?.required).toContain("tabId");
      if (names.has("card_request"))
        expect(description("card_request")).toContain(
          "Opensteer fills the card into the page without returning it. A script in that page can read it.",
        );
      const pluginInput = "use plugin_resume with the returned executionId instead.";
      if (names.has("plugin_resume")) {
        expect(instructions).toContain(pluginInput);
        expect(description("plugin_resume")).toBe(
          "Resume plugin input with executionId. Each call waits up to 25 seconds while pending.",
        );
        expect(input("plugin_resume")?.properties).not.toHaveProperty("taskId");
      } else {
        expect(instructions).not.toContain("plugin_resume");
        expect(instructions).not.toContain("executionId");
      }
      for (const name of ["browser_use", "computer_use", "plugin_execute"])
        if (names.has(name))
          expect(input(name)?.properties?.code).toMatchObject({
            maxLength: requestOperationCallsMaxLength,
          });
      const covering = grant.scope === "selected" ? grant.resources : [];
      const kinds = new Set(covering.map(({ kind }) => kind));
      if (kinds.has("device-apps") && !kinds.has("device")) {
        // Mac apps it may name; no phone screen unless one is held, or a whole device, maybe a phone.
        expect(input("computer_use")?.required).toContain("app");
        expect(description("computer_use")).not.toMatch(/phone|\.observe\(\)/u);
      }
      if (
        grant.scope === "selected" &&
        covering.length === 1 &&
        covering[0]!.kind === "guest-browser"
      )
        expect(visible).not.toMatch(/browser_use|Guest/u);
      if (grant.scope === "selected" && grant.resources[0]?.kind === "device-thing") {
        if (grant.resources[0].app) {
          expect(input("computer_use")?.required).toContain("app");
          expect(input("computer_use")?.required).toContain("computerId");
          expect(description("computer_use")).not.toMatch(/phone|\.observe\(\)/u);
        } else {
          expect(input("computer_use")?.properties).not.toHaveProperty("app");
        }
      }
      if (
        grant.scope === "selected" &&
        grant.resources[0]?.kind === "plugin" &&
        grant.resources[0].access === "read"
      ) {
        expect(names.has("plugin_call")).toBe(true);
        expect(names.has("plugin_execute")).toBe(false);
      }
      if (names.has("plugin_execute"))
        expect(description("plugin_call")).not.toContain("Only read tools run.");
      if (grant.scope === "selected" && !grant.tasks) {
        expect(names.has("opensteer_ai_account_list")).toBe(false);
        // A connection can follow a Request it made itself without access to tasks.
        const related =
          instructions.match(/\bopensteer_(?:task|request|delegation|subagent|automation)_\w+/gu) ??
          [];
        expect(related).toEqual(
          names.has("opensteer_request_read") ? ["opensteer_request_read"] : [],
        );
      }
      if (names.has("opensteer_command"))
        expect(instructions).toContain(
          "use opensteer_request_read with requestId and optional waitMs",
        );
      if (grant.scope === "selected" && grant.tasks) {
        expect(input("opensteer_task_create")?.properties).not.toHaveProperty("aiAccountId");
        expect(input("opensteer_task_create")?.properties).not.toHaveProperty("model");
        expect(instructions).not.toMatch(/Chrome|computer_apps|plugin_search/u);
      }
      if (names.has("browser_use")) expect(instructions).toContain("returned operationId");
      // A selected grant learns how to say what it needs, and of nothing it does not hold.
      const askForMore =
        "ask_person can explain a need but cannot grant access. The person can share more under Connected agents.";
      if (grant.scope === "selected" && names.has("ask_person"))
        expect(instructions).toContain(askForMore);
      else expect(instructions).not.toContain(askForMore);
    },
  );

  it("offers both Passwords tools on every Home: saved logins and cards belong to each Mac", async () => {
    const { tools, instructions } = await measureMcpContext("connection", { grant: full });
    expect(tools.map(({ name }) => name)).toContain("saved_login_request");
    expect(tools.map(({ name }) => name)).toContain("card_request");
    expect(instructions).not.toMatch(/Home computer|main computer|Home Mac/u);
  });

  it("answers every refusal outside the grant as not_found, same words, no reason and no advice", () => {
    // Classification follows the target check, even when its wording changes.
    const hidden = [
      "Task is unavailable",
      "Parent task is unavailable",
      "Item is unavailable in this task",
      "Item is unavailable in this subagent",
      "Plugin execution is unavailable to this caller.",
      "Plugin tool is unavailable to this caller.",
      "This tab is unavailable to this connected agent.",
      "This resource is not shared with this connected agent.",
      "That browser profile is not shared with this connected agent.",
      "A connected agent works only in a browser profile shared with it, never in a Guest tab.",
    ];
    hidden.push("A future lookup with completely different wording.");
    for (const message of hidden)
      for (const code of ["forbidden", "not_found"] as const)
        for (const access of ["read", "write"] as const)
          expect(
            agentToolFailure(
              new OpensteerError({
                code,
                message,
                next: "Ask the person.",
                reason: "target-unavailable",
              }),
              access,
              undefined,
              true,
            ),
          ).toEqual({
            code: "not_found",
            message: "That item doesn't exist or isn't shared with you.",
            retryable: false,
          });
  });

  it("uses the same failure for a plugin outside the grant and a missing installation", () => {
    const next = "The person controls plugin access.";
    const hidden = new OpensteerError({
      code: "forbidden",
      message: "Plugin operation is unavailable to this caller.",
      next,
      reason: "plugin-target-unavailable",
    });
    for (const error of [
      hidden,
      new PluginServiceError("forbidden", "Plugin operation is not authorized", hidden.reason),
      new PluginServiceError("engine", "Plugin engine operation failed", "AppNotFound"),
      new PluginServiceError("engine", "Plugin engine operation failed", "SkillAppNotFound"),
    ]) {
      expect(agentToolFailure(error, "read", undefined, true)).toEqual({
        code: "not_found",
        message: "That item doesn't exist or isn't shared with you.",
        retryable: false,
      });
    }
    const { code, message } = hidden;
    expect(
      agentToolFailure(new OpensteerError({ code, message, next }), "read", undefined, true),
    ).toMatchObject({ code, message, next });
    // A not_found never carries advice, whatever refused the plugin operation.
    expect(
      agentToolFailure(
        new PluginServiceError("forbidden", "Plugin operation is not authorized"),
        "read",
        undefined,
        true,
      ),
    ).toEqual({
      code: "not_found",
      message: "That item doesn't exist or isn't shared with you.",
      retryable: false,
    });
    expect(
      agentToolFailure(
        new PluginServiceError("forbidden", "Plugin operation is not authorized"),
        "read",
      ),
    ).toMatchObject({ code: "access_denied", message, next });
  });

  it("distinguishes retrying a plugin read from repeating a change", () => {
    const error = new PluginServiceError("unavailable", "The server is offline.");
    expect(agentToolFailure(error, "read").next).toBe(
      "No result was returned. You can retry this read.",
    );
    expect(agentToolFailure(error, "write").next).toContain("Earlier calls may have taken effect.");
  });

  it("keeps a database permission failure private", () => {
    const failure = Object.assign(new Error("a private database failure"), { code: "42501" });
    expect(agentToolFailure(failure, "write", undefined, true)).toMatchObject({
      code: "internal",
      message: "Opensteer hit an internal error.",
    });
  });
});
