import { describe, expect, it } from "vitest";
import { hostLineParts, planHostLine } from "./host-line-parts.js";

describe("a one-line host's parts", () => {
  it.each([
    ["evil-google.com", "", [], "evil-google.com"],
    ["accounts.google.com.evil.example", "", ["accounts.", "google.", "com."], "evil.example"],
    ["xn--pypal-4ve.com", "", [], "xn--pypal-4ve.com"],
    ["http://192.168.1.20:8080", "http://", [], "192.168.1.20:8080"],
    ["http://evil.example", "http://", [], "evil.example"],
    [
      "shop.averyveryverylongcompanyname.co.uk",
      "",
      ["shop."],
      "averyveryverylongcompanyname.co.uk",
    ],
    [
      "http://accounts.google.com.evil.example:8443",
      "http://",
      ["accounts.", "google.", "com."],
      "evil.example:8443",
    ],
    ["user.github.io", "", [], "user.github.io"],
    ["localhost:3000", "", [], "localhost:3000"],
  ])("keeps the registrable domain of %s whole", (host, scheme, labels, kept) => {
    const parts = hostLineParts(host);
    expect(parts).toEqual({ kept, labels, scheme });
    expect(`${parts.scheme}${parts.labels.join("")}${parts.kept}`).toBe(host);
  });
});

describe("what a one-line host draws in its room", () => {
  // Each character 10 wide, an ellipsis 10.
  const plan = (host: string, room: number, before = "", after = "") => {
    const parts = hostLineParts(host);
    const pieces: Record<string, string> = {
      after,
      before,
      ellipsis: "…",
      kept: parts.kept,
      scheme: parts.scheme,
      whole: `${before}${host}${after}`,
      ...Object.fromEntries(parts.labels.map((label, index) => [`label:${index}`, label])),
    };
    return planHostLine({ parts, room, width: (piece) => (pieces[piece] ?? "").length * 10 });
  };

  it("draws it all where it fits", () => {
    expect(plan("github.com", 200, "· ", " says")).toEqual({
      after: "whole",
      before: true,
      dropped: 0,
      kind: "line",
    });
  });

  it("draws it all in exactly the room its words take, though its pieces' rounded widths add up to more", () => {
    const widths: Record<string, number> = {
      "label:0": 58.67,
      ellipsis: 11,
      kept: 69,
      whole: 126.33,
    };
    expect(
      planHostLine({
        oneLine: true,
        parts: hostLineParts("analytics.google.com"),
        room: 126.33,
        width: (piece) => widths[piece] ?? 0,
      }),
    ).toMatchObject({ dropped: 0, kind: "line" });
  });

  it("gives up the words around it first, entirely, before any of the host", () => {
    // The host fits alone, with room for a stump of what follows it.
    expect(plan("github.com", 140, "Switch to tab · ", " · Loading…")).toEqual({
      after: "stump",
      before: false,
      dropped: 0,
      kind: "line",
    });
    // The host loses a label: nothing around it is drawn.
    expect(plan("accounts.google.com.evil.example", 250, "· ", " · Loading…")).toEqual({
      after: "none",
      before: false,
      dropped: 1,
      kind: "line",
    });
  });

  it("gives up whole labels from the left, never the registrable domain", () => {
    // "…com.evil.example" is 170; "…evil.example", 130.
    expect(plan("accounts.google.com.evil.example", 170)).toMatchObject({ dropped: 2 });
    expect(plan("accounts.google.com.evil.example", 140)).toMatchObject({ dropped: 3 });
    expect(plan("accounts.google.com.evil.example", 110)).toEqual({ kind: "wrap" });
    // A registrable domain, an IP address with its port: never cut, so a second line.
    expect(plan("evil-google.com", 110)).toEqual({ kind: "wrap" });
    expect(plan("http://192.168.1.20:8080", 200)).toEqual({ kind: "wrap" });
    expect(plan("http://evil.example", 30)).toEqual({ kind: "wrap" });
  });

  it("cuts the registrable domain's end where it may not take a second line", () => {
    const oneLine = (host: string, room: number) => {
      const parts = hostLineParts(host);
      return planHostLine({ oneLine: true, parts, room, width: (piece) => widths(parts)[piece]! });
    };
    const widths = (parts: ReturnType<typeof hostLineParts>): Record<string, number> => ({
      after: 0,
      before: 0,
      ellipsis: 10,
      kept: parts.kept.length * 10,
      scheme: parts.scheme.length * 10,
      ...Object.fromEntries(
        parts.labels.map((label, index) => [`label:${index}`, label.length * 10]),
      ),
    });
    // Whole while it fits, labels from the left while that is enough, as on any line.
    expect(oneLine("resy.com", 80)).toMatchObject({ dropped: 0, kind: "line" });
    expect(oneLine("dashboard.stripe.com", 110)).toMatchObject({ dropped: 1, kind: "line" });
    // Then the domain keeps its start in the one line, never a second.
    expect(oneLine("dashboard.stripe.com", 60)).toEqual({ kind: "cut" });
  });
});
