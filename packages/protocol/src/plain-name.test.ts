import { describe, expect, it } from "vitest";
import { foldedName, isPlainName, namedOrShown } from "./plain-name.js";

describe("a name that may stand for what it names", () => {
  it.each([
    "Gmail",
    "Alex's MacBook Pro",
    "Tim’s iPhone (2)",
    "Büro 2 – Łódź",
    // An é as some systems write it, in two characters.
    "Cafe\u0301",
    "/Users/alex/My Files",
    "C:\\Users\\alex",
    "named.read",
    "mcp__files/read:all",
    "東京 Mac",
    "カレンダー",
    "캘린더",
    "Mac של דנה",
    "تقويم",
  ])("is plain: %s", (name) => {
    expect(isPlainName(name)).toBe(true);
  });

  it.each([
    "",
    "A".repeat(81),
    "Shortened…",
    "Two  spaces",
    "Gmail|",
    "Gmail`",
    // Letters that look like Latin ones, from any script and block, a whole word of them too.
    "Gma\u0456l",
    "\u0420\u0430\u0443",
    "\u041c\u0430",
    "\u0391\u0392",
    "MacBook \u0410\u043b\u0435\u043a\u0441\u0435\u044f",
    "Gma\u0131l",
    "\u0262\u1d0d\u1d00\u026a\u029f",
    "\u13a0\u13a1",
    "Gmai\u217c",
    "\uff27\uff4d\uff41\uff49\uff4c",
    "\u017fafe",
    "\u0138ey",
    "\u00d0ropbox",
    "\ufb01le",
    // Two scripts in one word: a Katakana letter and a Han one can look the same.
    "\u529b\u30e1\u30e9",
    "Gmail\u30a2\u30d7\u30ea",
    "👩‍💻",
    "Gmail''",
    "Gmail’’",
    ...["\u0022", "“", "”", "„", "«", "»", "″", "＂", "「", "」", "❝"].map(
      (mark) => `Gmail${mark}`,
    ),
    ...["\u200b", "\u202e", "\u2066", "\u00ad", "\u3164", "\u00a0", "\n"].map(
      (unseen) => `Gmail${unseen}x`,
    ),
  ])("is not: %j", (name) => {
    expect(isPlainName(name)).toBe(false);
  });

  it("takes names for the same whatever their case, accents, spaces and punctuation", () => {
    for (const name of ["studio mac", "Studio  Mac", "StudioMac", "Stúdio-Mac", "ＳＴＵＤＩＯ mac"])
      expect(foldedName(name), name).toBe(foldedName("Studio Mac"));
    expect(foldedName("Studio Mac 2")).not.toBe(foldedName("Studio Mac"));
    // These have a stroke that no form of Unicode takes off, and are plain letters all the same.
    for (const [name, other] of [
      ["Gmai\u0142", "Gmail"],
      ["\u0141\u00d8\u0110\u0166\u0126", "loDth"],
    ] as const) {
      expect(isPlainName(name), name).toBe(true);
      expect(foldedName(name), name).toBe(foldedName(other));
    }
  });

  it("puts the ID beside a name that does not tell, and counts those that are the same", () => {
    expect(
      namedOrShown(
        [
          { id: "mcn_1", name: "Codex" },
          { id: "mcn_2", name: "\u0421odex" },
          { id: "mcn_3", name: "Helper" },
          { id: "mcn_4", name: "Helper" },
        ],
        "agents",
      ),
    ).toEqual(["“Codex”", "2 agents called “Helper”", "“\u0421odex” (mcn_2)"]);
  });
});
