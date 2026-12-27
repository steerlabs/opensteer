import { createId, everythingAgentGrant } from "@opensteer/core";
import { expect, it } from "vitest";
import { connectionToolSchema } from "../connection-tools.js";
import {
  opensteer_plugin_activate,
  opensteer_plugin_publish,
  opensteer_plugin_remove,
  opensteer_plugin_start,
  opensteer_plugin_stop,
  plugin_call,
  plugin_execute,
  plugin_resume,
} from "./plugins.js";

it("advertises only applicable hosted fields and keeps the connection namespace", () => {
  const properties = (tool: typeof plugin_execute | typeof plugin_resume | typeof plugin_call) =>
    Object.keys(tool.advertisedInputSchema?.properties ?? {}).sort();
  expect(properties(plugin_call)).toEqual(["calls", "operationKey", "reason"]);
  expect(properties(plugin_execute)).toEqual(["code"]);
  expect(properties(plugin_resume)).toEqual(["executionId"]);
  const connected = connectionToolSchema(plugin_execute, everythingAgentGrant);
  expect(connected.required).toContain("namespace");
  expect(connected.properties).not.toHaveProperty("taskId");
  expect(
    plugin_execute.input.safeParse({ code: "return 1", taskId: createId("thread") }).success,
  ).toBe(true);
});

it("accepts an installation selector while retaining single-installation calls", () => {
  const input = { pluginId: "calendar", deviceId: createId("device") };
  for (const tool of [opensteer_plugin_start, opensteer_plugin_stop]) {
    expect(tool.input.parse(input)).toEqual(input);
    expect(tool.input.parse({ pluginId: input.pluginId })).toEqual({ pluginId: input.pluginId });
  }
});

it("tells agents that activating a version keeps local data and updates shared links", () => {
  const { description } = opensteer_plugin_activate;
  expect.soft(description).toMatch(/local (?:data|storage)/iu);
  expect.soft(description).toMatch(/\blinks?\b/iu);
  expect(description).toMatch(/without persistent storage/iu);
});

it("explains that share links can still show the previous version", () => {
  for (const tool of [opensteer_plugin_publish, opensteer_plugin_activate]) {
    expect(tool.description).toMatch(/links.*previous version/iu);
    expect(tool.description).toMatch(/shared plugin.*shareable page.*existing links/iu);
  }
});

it("explains which plugin data may remain after removal", () => {
  expect(opensteer_plugin_remove.description).toMatch(/managed data/iu);
  expect(opensteer_plugin_remove.description).toMatch(/files may remain.*reconnect/iu);
});
