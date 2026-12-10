import { expect, it } from "vitest";
import { toolsFor } from "../index.js";
import { computer_use } from "./computer.js";

it("offers computer_use to Trigger occurrences and watches (T5 / Y9)", () => {
  const accessMode = "full-access";
  expect(toolsFor({ kind: "program", program: { kind: "trigger" }, accessMode })).toContain(
    computer_use,
  );
  expect(toolsFor({ kind: "program", program: { kind: "watch" }, accessMode })).toContain(
    computer_use,
  );
});

it("keeps excluded tools out of the program tool surface while unlocking script tools (T5 / Y9)", () => {
  const names = new Set(
    toolsFor({ kind: "program", program: { kind: "trigger" }, accessMode: "full-access" }).map(
      (tool) => tool.name,
    ),
  );
  for (const unlocked of [
    "tab_list",
    "tab_open",
    "tab_close",
    "tab_organize",
    "tab_group_update",
    "opensteer_plugin_publish",
    "opensteer_plugin_start",
    "opensteer_plugin_stop",
    "send_to_person",
    "ask_person",
    "computer_use",
    "access_request",
    "opensteer_request_answer",
    "opensteer_request_withdraw",
    "opensteer_delegation_cancel",
    "opensteer_plugin_list",
    "opensteer_plugin_install",
    "opensteer_plugin_export",
    "opensteer_plugin_activate",
    "opensteer_plugin_remove",
    "opensteer_plugin_catalog",
    "plugin_resources",
    "opensteer_plugin_resource_update",
  ]) {
    expect(names, `expected ${unlocked} to be unlocked for scripts`).toContain(unlocked);
  }
  for (const excluded of [
    "opensteer_subagent_stop",
    "discover",
    "browser_use",
    "browser_connect",
    "show_to_person",
    "saved_login_request",
    "card_request",
    "chrome_cookies_request",
  ]) {
    expect(names, `expected ${excluded} to stay excluded for scripts`).not.toContain(excluded);
  }
});
