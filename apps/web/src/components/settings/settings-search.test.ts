import { describe, expect, it } from "vitest";
import { searchSettings } from "./settings-search.js";

const available = {
  quietTasks: true,
  manager: true,
  privacy: true,
  point: true,
  export: true,
  name: true,
};

describe("Settings search", () => {
  it("routes words and aliases to the row and skips duplicate parent links", () => {
    expect(searchSettings("  GOOGLE suggestions ", available)).toMatchObject([
      { section: "general", suffix: "#settings-suggestions" },
    ]);
    expect(searchSettings("option space hotkey", available)).toMatchObject([
      { section: "general", label: "Point and Ask", suffix: "#settings-point" },
    ]);
    expect(searchSettings("manager", available)[0]).toMatchObject({
      section: "general",
      suffix: "#settings-manager",
    });
    expect(searchSettings("diagnostics", available)).toMatchObject([
      { section: "general", suffix: "#settings-general-problems" },
    ]);
    for (const term of ["custom interface", "standard", "desktop preview"]) {
      expect(searchSettings(term, available)).toContainEqual(
        expect.objectContaining({ section: "general", suffix: "#settings-general-interface" }),
      );
    }
    expect(searchSettings("sign ins", available)[0]).toMatchObject({ section: "sign-ins" });
    expect(searchSettings("work location", available)).toMatchObject([{ section: "ai" }]);
  });
  it("finds Company only with one", () => {
    expect(searchSettings("company", available)).toEqual([]);
    expect(searchSettings("company", { ...available, company: true })).toMatchObject([
      { section: "company" },
    ]);
  });
  it("omits controls the current app or host does not offer", () => {
    const limited = {
      quietTasks: false,
      manager: false,
      privacy: false,
      point: false,
      export: false,
      name: false,
    };
    for (const search of [
      "quiet tasks",
      "personal manager",
      "telemetry",
      "screenshot",
      "export",
      "your name",
    ]) {
      expect(searchSettings(search, available)).toHaveLength(1);
      expect(searchSettings(search, limited)).toEqual([]);
    }
  });

  it("keeps Linux out of local search and points available tools at their own disclosures", () => {
    expect(searchSettings("cloud computer", available)).toMatchObject([
      { section: "account", suffix: "#settings-account-cloud" },
    ]);
    for (const query of ["Linux", "SSH keys", "T3", "pcc"]) {
      expect(searchSettings(query, available)).toEqual([]);
    }
    const linux = { ...available, linux: true };
    expect(searchSettings("Ubuntu", { ...available, personalLinux: true })).toMatchObject([
      {
        section: "account",
        label: "Your agents’ computer",
        suffix: "/cloud-computer#linux-workspace",
      },
    ]);
    expect(
      searchSettings("Main computer", { ...available, personalLinux: true, plannedLinux: true }),
    ).toMatchObject([
      {
        section: "account",
        label: "Main computer and sandboxes",
        suffix: "/cloud-computer#linux-workspace",
      },
    ]);
    expect(searchSettings("Linux workspace", linux)).toMatchObject([
      { section: "account", suffix: "/cloud-computer#linux-workspace" },
    ]);
    expect(searchSettings("T3", linux)).toEqual([]);
    expect(searchSettings("T3", { ...linux, linuxSsh: true })).toMatchObject([
      { section: "account", suffix: "/cloud-computer#linux-t3-connection" },
    ]);
    expect(searchSettings("workers", linux)).toEqual([]);
    for (const query of ["Extra computers", "heavy work", "workers"]) {
      expect(searchSettings(query, { ...linux, linuxWorkers: true })).toMatchObject([
        { section: "account", suffix: "/cloud-computer#linux-workers" },
      ]);
    }
  });
});
