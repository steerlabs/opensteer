import { describe, expect, it } from "vitest";
import { searchSettings } from "./settings-search.js";

const available = { quietTasks: true, suggestions: true, privacy: true, export: true, name: true };

describe("Settings search", () => {
  it("routes words and aliases to the row and skips duplicate parent links", () => {
    expect(searchSettings("  GOOGLE suggestions ", available)).toMatchObject([
      { section: "general", suffix: "#settings-suggestions" },
    ]);
    expect(searchSettings("diagnostics", available)).toMatchObject([
      { section: "general", suffix: "#settings-general-problems" },
    ]);
    expect(searchSettings("sign ins", available)[0]).toMatchObject({ section: "sign-ins" });
    expect(searchSettings("work location", available)).toMatchObject([{ section: "ai" }]);
  });
  it("omits controls the current app or host does not offer", () => {
    const limited = {
      quietTasks: false,
      suggestions: false,
      privacy: false,
      export: false,
      name: false,
    };
    for (const search of ["quiet tasks", "Google", "telemetry", "export", "your name"]) {
      expect(searchSettings(search, available)).toHaveLength(1);
      expect(searchSettings(search, limited)).toEqual([]);
    }
  });
});
