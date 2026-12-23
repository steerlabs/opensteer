import { grantOffersTool } from "@opensteer/agent-tools";
import { OpensteerError } from "@opensteer/core";
import { connectionStateAreas } from "@opensteer/agent-tools/tools";
import { commandHolds, type CommandHolder } from "@opensteer/database";
import { commandSchemaVariants } from "@opensteer/protocol";
import { commandRow, type CommandRow, type CommandType } from "@opensteer/protocol/command-table";
import { z } from "zod";
import { retiredHomeCommand } from "../commands/owner-commands.js";
import type { AgentCaller } from "./agent-caller.js";

/**
 * One command's input as JSON Schemas, one per variant: without its key, and without any secret
 * path unless that path is explicitly in `allowedSecretPaths` (S1/S2).
 */
export function commandInputSchemas(
  type: CommandType,
  allowedSecretPaths: readonly string[] = [],
  selected = false,
): Record<string, unknown>[] {
  const row = commandRow(type) as CommandRow;
  const allowed = new Set(allowedSecretPaths);
  return commandSchemaVariants(type, selected).map((variant) => {
    const schema = z.toJSONSchema(variant, {
      io: "input",
      unrepresentable: "any",
    }) as Record<string, unknown>;
    dropPath(schema, ["idempotencyKey"]);
    for (const path of row.secretFields ?? []) {
      if (allowed.has(path) && row.agentMaySet?.includes(path)) {
        const properties = schema.properties as Record<string, Record<string, unknown>> | undefined;
        if (type === "trigger.secrets.set" && path === "set" && properties?.set) {
          properties.set.description =
            "Values to set (accepted directly only at Full access on automations in your own lineage; otherwise omit set and pass names to ask the person).";
        }
        continue;
      }
      dropPath(schema, path.split("."));
    }
    return schema;
  });
}

export const unsupportedCommand = () =>
  new OpensteerError({
    code: "forbidden",
    reason: "command-not-offered",
    message: "This Home doesn't offer that command.",
  });

/** Retired commands and dedicated-tool actions cannot be sent through opensteer_command. */
export function directSendRefusal(
  type: CommandType,
  holder: CommandHolder,
): OpensteerError | undefined {
  if (retiredHomeCommand(type)) return unsupportedCommand();
  if (holder.scope === "selected" && type === "thread.start")
    return new OpensteerError({
      code: "forbidden",
      reason: "selected-grant",
      message: "With selected access, a new task uses the Home's default AI account.",
      next: "Start it with opensteer_task_create.",
    });
  return undefined;
}

/** List only actions a caller can initiate. A command that merely points back
 * to the person's existing decision remains readable through its Request. */
export function commandListed(
  type: CommandType,
  holder: CommandHolder,
  kind: AgentCaller["kind"],
): boolean {
  if (!commandHolds(type, holder) || directSendRefusal(type, holder)) return false;
  // A connection's answer only points at the person's own Request: readable there, not initiated.
  if (kind === "connection" && type === "request.respond") return false;
  const { answersAsk, faces } = commandRow(type) as CommandRow;
  return !answersAsk || faces.some((_, index) => !answersAsk.faces.includes(index));
}

/** Sources for the IDs in the *offered* schema. Never name a read outside the grant. */
export function commandInputSources(
  type: CommandType,
  schemas: readonly Record<string, unknown>[],
  { scope, grant, mode }: CommandHolder,
  kind: AgentCaller["kind"],
): Record<string, string> {
  const connected = kind === "connection";
  const offers = (name: Parameters<typeof grantOffersTool>[1]) =>
    grantOffersTool(grant ?? undefined, name, mode);
  const family = commandRow(type).family;
  const sources: Record<string, string> = {};
  const from = (field: string, source: string) => {
    const path = field.split(".");
    if (schemas.some((schema) => hasField(schema, path))) sources[field] = source;
  };
  if (type === "request.respond") {
    from("requestId", "opensteer_state requests → requests[].request.id");
    from("expectedRevision", "opensteer_request_read → request.revision");
    from(
      "response.optionId",
      "opensteer_request_read → request.presentation for an answerable question",
    );
  }
  if (type === "connection.update")
    from("expectedRevision", "opensteer_state connections → connections[].grantRevision");
  if (type === "node.stop")
    from("nodeId", "opensteer_task_read with view activity → items[].subagentId");
  if (type === "thread.sendMessage" || type === "thread.start")
    from(
      "execution",
      scope === "selected"
        ? "opensteer_task_read → task.aiAccountId and task.modelSelection"
        : "opensteer_state engines → harnesses[] and models[]",
    );
  if (type === "thread.sendMessage")
    from("quotedMessageId", "opensteer_task_read → items[].itemId for a message");
  const tasks = connected ? "discover → task id" : "opensteer_task_list → tasks[].id";
  from("threadId", tasks);
  from("parentThreadId", tasks);
  if (type.startsWith("thread.input.")) {
    for (const field of ["messageId", "beforeMessageId"])
      from(field, "opensteer_task_queue action list → items[].messageId");
    from("expectedRevision", "opensteer_task_queue action list → items[].revision");
    from(
      "content",
      "Replaces the entire queued message. Omitted files and places are removed. You can add ready uploads and keep existing places.",
    );
  }
  if (type.startsWith("thread.") || type.startsWith("task.group."))
    from(
      "groupId",
      scope === "selected"
        ? "opensteer_task_read → task.groupId"
        : "opensteer_state settings → taskGroups[].id",
    );
  if (type === "thread.execution.update") {
    if (scope === "selected") from("harnessInstanceId", "opensteer_task_read → task.aiAccountId");
    from(
      "modelSelection",
      scope === "selected"
        ? "opensteer_task_read → task.modelSelection"
        : "opensteer_state engines with modelPage.harnessInstanceId → models[]",
    );
  }
  if (type === "harness.extraModels.set")
    from(
      "modelIds",
      "All of the account's: the provider's own IDs of models it runs and its list leaves out. The ones set now are in opensteer_state engines → harnesses[].extraModelIds",
    );
  if (type === "execution.preferences.remember") {
    from(
      "selection",
      "opensteer_state engines → harnesses[] and models[] for the selected account",
    );
    from("allowedModels", "opensteer_state engines with modelPage.harnessInstanceId → models[]");
  }
  from("assignmentId", "opensteer_task_read → recentRuns[].delegationId");
  if (family !== "plugins") {
    from("runId", "opensteer_task_read → recentRuns[].runId");
    from("expectedRunId", "opensteer_task_read → recentRuns[].runId");
  }
  // These are complete value objects. They may refer to several resources
  // of different kinds. There is no single ID that identifies the whole input.
  from("grant", "opensteer_state connections → connections[].grant");
  if (type === "plugins.connection.set" || type === "plugins.publish")
    from("connection.grant", "opensteer_state connections → connections[].grant");
  from("agentConnectionId", "opensteer_state connections → connections[].id");
  if (type.startsWith("connection."))
    from("connectionId", "opensteer_state connections → connections[].id");
  if (family === "chats" && scope === null) {
    from("accountId", "opensteer_state chats → accounts[].id");
    from("connectionId", "opensteer_state chats → connections[].id");
    if (type === "channel.chat.create")
      from("conversation.id", "The conversation on the chat provider for this account");
  }
  if (family === "plugins") {
    const plugin = connected
      ? "discover → pass the plugin id to discover for item.pluginId"
      : "opensteer_plugin_list → plugins[].id";
    const requirements = connected
      ? "discover → plugin detail item.requirements"
      : "opensteer_plugin_list → plugins[].requirements";
    from("pluginId", plugin);
    if (type.startsWith("plugins.server.") && type !== "plugins.server.install")
      from(
        "deviceId",
        connected
          ? "discover → plugin detail item.server.installations[].deviceId"
          : "opensteer_plugin_list → plugins[].server.installations[].deviceId",
      );
    if (type === "plugin.oauthApp.save")
      from(
        "input.clientId",
        "The OAuth application registered with the provider. The person supplies its secret.",
      );
    if (type === "plugins.install")
      from(
        "source.catalogId",
        scope === "selected"
          ? "opensteer_plugin_catalog → items[].id. Use the installed pluginId with connection.update to request access."
          : "opensteer_plugin_catalog → items[].id",
      );
    if (type === "plugins.hosted.exec")
      from("expectedReleaseId", "plugins.hosted.inspect → result.hosted.releases.current.id");
    from("requirement", `${requirements} keys`);
    from("scope", `${requirements}[requirement].scope`);
    from("runId", "plugin_resources workflows → items[].id");
    from("scheduleId", "plugin_resources schedules → schedules[].id");
    from("webhookId", "plugin_resources webhooks → webhooks[].id");
    from(
      "workflow",
      connected
        ? "plugin_resources workflows → items[].workflow from prior runs. Declarations are unavailable on a connection."
        : "plugin_resources workflows → definitions or items[].workflow",
    );
    from(
      "schedule",
      connected
        ? "plugin_resources schedules → schedules[].name. Declarations are unavailable on a connection."
        : "plugin_resources schedules → definitions or schedules[].name",
    );
    if (scope !== "selected" || type === "plugins.account.unlink") {
      const accounts = connected
        ? "discover → plugin detail item.accounts[].accountId"
        : "opensteer_plugin_list → plugins[].links[].account";
      from("accountId", scope === "selected" ? accounts + " for writable user links" : accounts);
    }
    if (scope !== "selected") {
      const accounts = connected
        ? "discover → plugin detail item.accountAccess"
        : "opensteer_plugin_list by pluginId → plugins[].accountAccess";
      from("expectedAccountAccess", accounts);
      from("accountAccess", accounts);
    }
  }
  if (type.startsWith("tab.")) {
    const tabs = connected ? "discover → tab id" : "tab_list → tabs[].tabId";
    for (const key of ["tabIds", "tabId", "beforeTabId"]) from(key, tabs);
    const groups = connected ? "discover → tab groupId" : "tab_list → groups[].groupId";
    from("groupId", groups);
    if (type === "tab.organize") from("group.groupId", groups);
    if (type === "tab.open") {
      from(
        "target.profileId",
        connected ? "discover → browser-profile id" : "browser_profile_list → profiles[].id",
      );
      from(
        "target.pluginId",
        offers("opensteer_plugin_list")
          ? connected
            ? "discover → plugin detail item.pluginId"
            : "opensteer_plugin_list → plugins[].id"
          : "Plugin pages require plugin access.",
      );
      if (offers("computer_use")) {
        from(
          "target.computerId",
          connected ? "discover → computer id" : "computer_list → computers[].computerId",
        );
        from("target.windowId", "computer_use → windowId");
        from("target.bundleId", "computer_use → approved app bundleId");
      } else {
        for (const key of ["computerId", "windowId", "bundleId"])
          from("target." + key, "Desktop and phone targets require computer access.");
      }
    }
  }
  if (type === "browser.session.close" || type === "browser.session.sign-in")
    from("sessionId", "browser.session.start → result.session.id when started directly");
  if (family === "browser") {
    const profile = connected
      ? "discover → browser-profile id"
      : "browser_profile_list → profiles[].id";
    from("profileId", profile);
    if (type === "browser.session.start") {
      from("input.profileId", profile);
      if (offers("opensteer_task_list")) from("input.threadId", tasks);
    }
  }
  if (type === "access.set" && grant && !connectionStateAreas(grant).includes("access")) {
    from("change", "This selection does not include any device, app or plugin to change.");
  }
  if (type === "access.set" && (!grant || connectionStateAreas(grant).includes("access"))) {
    for (const name of ["change.deviceId", "change.source.deviceId"])
      from(name, "opensteer_state access → devices[].deviceId");
    from("change.pluginId", "opensteer_state access → plugins[].pluginId");
    from(
      "change.source.accountId",
      "opensteer_state access → plugins[].sources[].source.accountId",
    );
    for (const field of ["appUserModelId", "bundleId", "desktopId", "teamId"])
      from("change.app." + field, "opensteer_state access → devices[].apps.set[].app");
    from("expectedRevision", "opensteer_state access → devices[].revision or plugins[].revision");
  }
  if (!grant || connectionStateAreas(grant).includes("devices")) {
    for (const field of ["machineId", "deviceId", "targetDeviceId"])
      from(field, "opensteer_state devices → machines[].id");
    for (const field of ["runnerId", "driverRunnerId"])
      from(field, "opensteer_state devices → machines[].selfRunnerId");
    if (type === "iphone.screen.attach" || type === "phone.screen.attach")
      from("target.deviceId", "opensteer_state devices → machines[].id");
    // The screen helper is a phone's screen driver, never its self Runner.
    if (type === "phone.screen.attach")
      from("runnerId", "opensteer_state devices → machines[].phoneDisplay.driver.runnerId");
    if (type === "browser.session.start")
      from("input.placement.runnerId", "opensteer_state devices → machines[].selfRunnerId");
    if (type === "browser.profile.create")
      from("input.homeRunnerId", "opensteer_state devices → machines[].selfRunnerId");
    if (type === "plugins.publish")
      from("parts.server.targetDeviceId", "opensteer_state devices → machines[].id");
  }
  if (family === "automations") {
    from("triggerId", "opensteer_automation_list → automations[].id");
    from("occurrenceId", "opensteer_automation_read → occurrences[].id");
    if (type === "trigger.create") from("input.anchorThreadId", tasks);
    if (type === "trigger.update")
      from("input.expectedRevisionId", "opensteer_automation_read → revision.id");
  }
  if (scope !== "selected") {
    if (type === "device.exit.enable" || type === "browser.exit.set") {
      const exit = "opensteer_state devices → browserExit";
      from("browserId", exit + ".browserId");
      if (type === "device.exit.enable") {
        from(
          "deviceId",
          "opensteer_state devices → machines[].id with the browser-exit capability",
        );
        from("expectedRevision", exit + ".devices[].revision for this device, or 0 if absent");
      } else {
        from("expectedVersion", exit + ".version");
        from("setting.deviceId", exit + ".devices[].deviceId of an enabled device");
        from("setting.revision", exit + ".devices[].revision of the same enabled device");
        from(
          "applyNow",
          exit +
            ".restartRequired. Omit unless asking to restart now and lose unsaved changes in all tabs.",
        );
      }
    }
    from("harnessInstanceId", "opensteer_state engines → harnesses[].id");
    from(
      "environmentId",
      "opensteer_state engines → harnesses[].environmentId or drivers[].environmentId",
    );
    from("enrollmentId", "opensteer_state devices → machines[].enrollmentId");
    if (family === "device-apps") {
      from("connectionId", "opensteer_state device-apps → connections[].id");
      from("grantId", "opensteer_state device-apps → grants[].id");
      const setupRequests = "opensteer_state device-apps → setupRequests[].id";
      from("setupRequestId", setupRequests);
      if (type === "integration.computer.setup.cancel") from("requestId", setupRequests);
      if (type === "integration.grant.create") {
        from("input.connectionId", "opensteer_state device-apps → connections[].id or null");
        from("input.installationId", "opensteer_state device-apps → installations[].id");
      }
      if (
        type === "integration.computer.setup.request" ||
        type === "integration.computer.setup.set"
      ) {
        from("input.deviceId", "opensteer_state devices → machines[].id");
        from("input.definitionId", "opensteer_state device-apps → installations[].definitionId");
        from(
          "input.app",
          connected
            ? "opensteer_state device-apps → connections[].app"
            : "computer_apps → installed Mac app identity",
        );
        from(
          "input.desktopApp",
          connected
            ? "opensteer_state device-apps → connections[].desktopApp"
            : "computer_apps → installed Windows or Linux app identity",
        );
      }
      if (type.startsWith("integration.computer."))
        from("input.runnerId", "opensteer_state devices → machines[].selfRunnerId");
    }
    if (type === "machine.access.update")
      from("expectedRevision", "opensteer_state devices → machines[].access.revision");
    if (type === "settings.plugin.enabled.set") {
      from("target", "opensteer_state device-apps → placements[].target");
      from("expectedRevision", "opensteer_state device-apps → placements[].revision");
    }
    if (type === "machine.access.session.stop")
      from("sessionId", "opensteer_state devices → machines[].access.activeSessions[].id");
    if (type === "integration.computer.session.stop")
      from("sessionId", "opensteer_state devices → machines[].computerUse.sessions[].sessionId");
    if (type === "viewer.name.update")
      from("expectedVersion", "opensteer_state settings → ownerNameVersion, including null");
    if (family === "engines") {
      from("connectionSlot", "opensteer_state engines → harnesses[].connections or setupMethods");
      from("driverKind", "opensteer_state engines → drivers[].driverKind for that environmentId");
      from("sourceId", "opensteer_state engines → drivers[].sources[].sourceId");
      from("stateKind", "opensteer_state engines → drivers[].sources[].stateKinds");
      from("config", "opensteer_state engines → drivers[].sources[].fields");
      from(
        "nativeModelId",
        "opensteer_state engines with modelPage.harnessInstanceId → models[].nativeModelId, or a saved modelSettings key",
      );
    }
    if (type === "session.revoke") from("sessionId", "opensteer_state sessions → sessions[].id");
    if (type.startsWith("browser.source.") || type === "browser.session.sign-in") {
      from("sourceId", "opensteer_state browser-sources → sources[].id");
      from("replaceSourceId", "opensteer_state browser-sources → sources[].id");
    }
    if (type === "personal.remoteAccess.request") {
      from("intent", "opensteer_state remote-access → mode and operation.id for recover");
      from("intent.operationId", "opensteer_state remote-access → operation.id");
    }
    if (type.startsWith("ui.")) {
      from("buildId", "opensteer_state ui → platforms[platform].builds[].buildId");
      from(
        "expectedActiveBuildId",
        "opensteer_state ui → platforms[platform].active.buildId or null",
      );
    }
  }
  return sources;
}

/** A field may exist only in one variant of a nested input. */
function hasField(node: unknown, path: readonly string[]): boolean {
  if (!node || typeof node !== "object") return false;
  const schema = node as Record<string, unknown>;
  for (const key of ["anyOf", "oneOf", "allOf"]) {
    const variants = schema[key];
    if (Array.isArray(variants) && variants.some((option) => hasField(option, path))) return true;
  }
  if (schema.items && hasField(schema.items, path)) return true;
  const fields = schema.properties as Record<string, unknown> | undefined;
  return (
    !!fields &&
    Object.hasOwn(fields, path[0]!) &&
    (path.length === 1 || hasField(fields[path[0]!], path.slice(1)))
  );
}

/** Removes a dotted path from a JSON Schema, through its properties and its unions. */
function dropPath(node: unknown, path: readonly string[]): void {
  if (!node || typeof node !== "object" || path.length === 0) return;
  const schema = node as Record<string, unknown>;
  for (const key of ["anyOf", "oneOf", "allOf"])
    if (Array.isArray(schema[key])) for (const option of schema[key]) dropPath(option, path);
  const properties = schema.properties as Record<string, unknown> | undefined;
  if (!properties || !(path[0]! in properties)) return;
  if (path.length === 1) {
    delete properties[path[0]!];
    if (Array.isArray(schema.required))
      schema.required = (schema.required as string[]).filter((name) => name !== path[0]);
    return;
  }
  dropPath(properties[path[0]!], path.slice(1));
}
