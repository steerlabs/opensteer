import { describe, expect, it } from "vitest";
import { searchSettings } from "./settings-search.js";

const available = {
  quietTasks: true,
  suggestions: true,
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
  it("omits controls the current app or host does not offer", () => {
    const limited = {
      quietTasks: false,
      suggestions: false,
      privacy: false,
      point: false,
      export: false,
      name: false,
    };
    for (const search of [
      "quiet tasks",
      "Google",
      "telemetry",
      "screenshot",
      "export",
      "your name",
    ]) {
      expect(searchSettings(search, available)).toHaveLength(1);
      expect(searchSettings(search, limited)).toEqual([]);
    }
  });
});
