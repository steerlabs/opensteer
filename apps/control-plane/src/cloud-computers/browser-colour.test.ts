import { describe, expect, it } from "vitest";
import { browserColours } from "./browser-colour.js";

const id = (n: number) => `x-${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
type Row = readonly [browserId: string, colour: number, erased?: "erased"];
const list = (rows: readonly Row[]) =>
  rows.map(([browserId, , erased], at) => ({ browserId, main: at === 0, erased: !!erased }));

// The apps are tested with the same examples.
describe("The colours of a computer's browsers", () => {
  it.each([
    ["x-00000003-0000-4000-8000-000000000000", 3],
    ["x-00000004-0000-4000-8000-000000000000", 6],
    ["x-00000005-0000-4000-8000-000000000000", 5],
    ["x-00000006-0000-4000-8000-000000000000", 8],
    ["x-00000007-0000-4000-8000-000000000000", 1],
    ["x-00000008-0000-4000-8000-000000000000", 4],
    ["x-00000009-0000-4000-8000-000000000000", 6],
    ["x-1", 8],
    ["x-2", 7],
    ["é", 5],
  ])("gives %s its own", (browserId, colour) => {
    expect(
      browserColours(
        list([
          ["m", 0],
          [browserId, colour],
        ]),
      ),
    ).toEqual([0, colour]);
  });

  it.each<[string, Row[]]>([
    ["the main one alone", [["m", 0]]],
    [
      "two that differ",
      [
        ["m", 0],
        [id(3), 3],
        [id(4), 6],
      ],
    ],
    [
      "two whose own is the same: the later one takes the next",
      [
        ["m", 0],
        [id(3), 3],
        [id(19), 4],
      ],
    ],
    [
      "the earlier one erased: the later one keeps its colour",
      [
        ["m", 0],
        [id(3), 3, "erased"],
        [id(19), 4],
      ],
    ],
    [
      "eight",
      [
        ["m", 0],
        [id(3), 3],
        [id(4), 6],
        [id(5), 5],
        [id(6), 8],
        [id(7), 1],
        [id(8), 4],
        [id(9), 7],
        [id(10), 2],
      ],
    ],
    [
      "a ninth, two of the eight erased: it takes one of theirs",
      [
        ["m", 0],
        [id(3), 3],
        [id(4), 6],
        [id(5), 5, "erased"],
        [id(6), 8],
        [id(7), 1],
        [id(8), 4, "erased"],
        [id(9), 7],
        [id(10), 2],
        [id(11), 5],
      ],
    ],
    [
      "a ninth, none free: its own",
      [
        ["m", 0],
        [id(3), 3],
        [id(4), 6],
        [id(5), 5],
        [id(6), 8],
        [id(7), 1],
        [id(8), 4],
        [id(9), 7],
        [id(10), 2],
        [id(11), 5],
      ],
    ],
  ])("gives %s", (_, rows) => {
    expect(browserColours(list(rows))).toEqual(rows.map(([, colour]) => colour));
  });
});
