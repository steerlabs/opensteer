import { expect, test } from "vitest";
import { grantOffersTool, toolsFor } from "../tools-for.js";
import { opensteer_plugin_try as tool } from "./plugins.js";

const path = "contacts";
const call = { tool: "list", input: { limit: 10 }, as: "ann" };
test("a try can just list, or call tools and jobs with fake accounts and settings", () => {
  expect(tool.input.parse({ path })).toEqual({ path });
  const input = {
    path,
    calls: [call, { job: "sync" }],
    accounts: { "crm:ann": "fake", "mail:ann#work": { api_key: "fake" } },
    settings: { ZONE: "UTC" },
  };
  expect(tool.input.parse(input)).toEqual(input);
  expect(tool.readsOnly?.(input)).toBe(true);
  expect(tool.readsOnly?.({ ...input, allowNetwork: true })).toBe(false);
});

test("a try takes up to 20 operations, without real links, implied network access or clock control", () => {
  expect(
    tool.input.safeParse({ path, calls: Array.from({ length: 20 }, () => call) }).success,
  ).toBe(true);
  for (const invalid of [
    { path: "" },
    { path, pluginId: "installed" },
    { path, allowNetwork: "yes" },
    { path, links: ["real"] },
    { path, calls: Array.from({ length: 21 }, () => call) },
    { path, calls: [{ advance: "1 day" }] },
    { path, calls: [{ ...call, job: "sync" }] },
    { path, calls: [{ ...call, as: "user\nheader" }] },
    { path, calls: [{ tool: "list", input: 42 }] },
    { path, accounts: { test: 123 } },
  ])
    expect(tool.input.safeParse(invalid).success).toBe(false);
});

test("only Runs and programs with the apps capability and authoring grant can try a draft", () => {
  const accessMode = "approval-required";
  for (const kind of ["run", "program", "connection"] as const) {
    const capabilities = { apps: true, pages: false, tabs: false, computerUse: false };
    expect(toolsFor({ kind, capabilities, accessMode }).includes(tool)).toBe(kind !== "connection");
    expect(
      toolsFor({ kind, capabilities: { ...capabilities, apps: false }, accessMode }),
    ).not.toContain(tool);
  }
  expect(
    grantOffersTool({ scope: "selected", tasks: true, resources: [] }, tool.name, "full-access"),
  ).toBe(false);
});
