import { describe, expect, it } from "vitest";
import {
  isModelNew,
  rankModelPickerSearch,
  scoreModelPickerSearch,
  type ModelPickerSearchableModel,
} from "./model-search.js";

describe("scoreModelPickerSearch", () => {
  it("ranks exact token matches ahead of fuzzier matches", () => {
    const exactScore = scoreModelPickerSearch(
      {
        driverKind: "opencode",
        providerDisplayName: "opencode",
        name: "Claude Opus 4.7",
        subProvider: "GitHub Copilot",
      },
      "copilot opus",
    );
    const fuzzyScore = scoreModelPickerSearch(
      {
        driverKind: "opencode",
        providerDisplayName: "opencode",
        name: "Claude Opus 4.7",
        subProvider: "GitHub Copilot",
      },
      "coplt op",
    );

    expect(exactScore).not.toBeNull();
    expect(fuzzyScore).not.toBeNull();
    expect(exactScore!).toBeLessThan(fuzzyScore!);
  });

  it("matches accents whether they are precomposed or decomposed", () => {
    const model: ModelPickerSearchableModel = {
      driverKind: "pi",
      providerDisplayName: "Pi",
      name: "Caf\u00e9 Pro",
    };
    expect(scoreModelPickerSearch(model, "Cafe\u0301 Pro")).not.toBeNull();
    expect(
      scoreModelPickerSearch({ ...model, name: "Cafe\u0301 Pro" }, "Caf\u00e9 Pro"),
    ).not.toBeNull();
  });

  it("matches aliases and gives favorites a ranking boost", () => {
    const base: ModelPickerSearchableModel = {
      driverKind: "claude",
      providerDisplayName: "Claude Code",
      name: "Claude Sonnet 4.6",
      aliases: ["sonnet"],
    };
    const regular = scoreModelPickerSearch(base, "sonnet");
    const favorited = scoreModelPickerSearch({ ...base, isFavorite: true }, "sonnet");
    expect(regular).not.toBeNull();
    expect(favorited).not.toBeNull();
    expect(favorited!).toBeLessThan(regular!);
  });
});

function instanceModels(
  driverKind: string,
  providerDisplayName: string,
  names: readonly string[],
): ModelPickerSearchableModel[] {
  return names.map((name) => ({ driverKind, providerDisplayName, name }));
}

const catalog: ModelPickerSearchableModel[] = [
  ...instanceModels("claude", "Claude Code", [
    "Claude Opus 5.5",
    "Claude Sonnet 5.5",
    "Claude Opus 5",
    "Claude Opus 4.8",
    "Claude Opus 4.7",
    "Claude Opus 4.6",
    "Claude Opus 4.5",
    "Claude Sonnet 4.6",
    "Claude Haiku 4.5",
  ]),
  ...instanceModels("codex", "Codex", [
    "GPT-6.1 Sol",
    "GPT-6 Astra",
    "GPT-6 Sol",
    "GPT-5.6 Sol",
    "GPT-5.5",
  ]),
  ...instanceModels("fx", "fx", ["Grok 4.7", "Grok 4.6", "Grok 4.5"]),
  {
    driverKind: "opencode",
    providerDisplayName: "OpenCode",
    name: "Kimi K3",
    subProvider: "Moonshot",
  },
];

function search(query: string, models: readonly ModelPickerSearchableModel[] = catalog): string[] {
  return rankModelPickerSearch(models, query, (model) => model).map((model) => model.name);
}

describe("rankModelPickerSearch", () => {
  it("keeps newest first when a version token narrows the family", () => {
    expect(search("opus 4")).toEqual([
      "Claude Opus 4.8",
      "Claude Opus 4.7",
      "Claude Opus 4.6",
      "Claude Opus 4.5",
    ]);
    expect(search("opus 5")).toEqual(["Claude Opus 5.5", "Claude Opus 5", "Claude Opus 4.5"]);
    expect(search("opus 5.")).toEqual(["Claude Opus 5.5"]);
  });

  it("still ranks an exact name above newer models that extend it", () => {
    expect(search("gpt-6 sol").slice(0, 2)).toEqual(["GPT-6 Sol", "GPT-6.1 Sol"]);
    expect(search("claude opus 5").slice(0, 2)).toEqual(["Claude Opus 5", "Claude Opus 5.5"]);
    expect(search("Grok 4.6")[0]).toBe("Grok 4.6");
  });

  it("weighs provider matches the same whether or not a model has a sub-provider", () => {
    const openCode = { driverKind: "opencode", providerDisplayName: "OpenCode" };
    expect(
      search("opencode", [
        { ...openCode, name: "Kimi K3", subProvider: "Moonshot" },
        { ...openCode, name: "Big Pickle" },
      ]),
    ).toEqual(["Kimi K3", "Big Pickle"]);
    expect(
      search("work", [
        { driverKind: "acp", providerDisplayName: "Network", name: "Beta" },
        { driverKind: "acp", providerDisplayName: "Work", name: "Alpha", subProvider: "Acme" },
      ]),
    ).toEqual(["Alpha", "Beta"]);
  });
});

describe("isModelNew", () => {
  it("computes the 7-day release window cleanly on the client", () => {
    const now = Date.parse("2026-06-15T12:00:00.000Z");
    expect(isModelNew("2026-06-12", now)).toBe(true);
    expect(isModelNew("2026-06-09", now)).toBe(true);
    expect(isModelNew("2026-06-01", now)).toBe(false);
    expect(isModelNew(undefined, now)).toBe(false);
    expect(isModelNew("not-a-date", now)).toBe(false);
  });
});
