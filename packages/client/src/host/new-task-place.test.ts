import { expect, it } from "vitest";
import type { TaskGroupView } from "@opensteer/core";
import type { ComposerComputers, ExecutionComputer } from "./execution-computers.js";
import { folderName, newTaskPlace } from "./new-task-place.js";

const sales = { id: "sales", name: "Sales" } as TaskGroupView;
const groups = [sales, { id: "hiring", name: "Hiring" } as TaskGroupView];
const computer = (name: string) => ({ environmentId: name, name }) as ExecutionComputer;
const mini = computer("Mac mini");
const one: ComposerComputers = { options: [mini], selected: mini };
const two: ComposerComputers = { options: [mini, computer("Laptop")], selected: mini };

/**
 * The line's parts in order, each after its lead; a folder by its path, as the line is given it,
 * and "+" where a group is offered.
 */
const line = (place: Partial<Parameters<typeof newTaskPlace>[0]>) =>
  newTaskPlace({ computers: one, folder: null, group: null, groups: [], ...place })
    .map(({ lead, name }) => [lead, name ?? "+"].filter(Boolean).join(" "))
    .join(" ");

it("says the computer, the folder and the group, in that order", () => {
  expect(line({ computers: two, folder: "/Users/a/Clients/acme", group: sales, groups })).toBe(
    "Run on Mac mini /Users/a/Clients/acme in Sales",
  );
  expect(line({ computers: two, group: sales, groups })).toBe("Run on Mac mini in Sales");
});

it("offers a group last while the task is in none, so choosing one moves no other name", () => {
  expect(line({ computers: two, groups })).toBe("Run on Mac mini +");
  expect(line({ computers: two, folder: "acme", groups })).toBe("Run on Mac mini acme +");
  expect(line({ folder: "acme", groups })).toBe("In acme +");
  expect(line({ groups })).toBe("+");
  for (const folder of [null, "acme"])
    for (const computers of [one, two]) {
      const place = { computers, folder, groups };
      const named = newTaskPlace({ ...place, group: sales });
      expect(newTaskPlace({ ...place, group: null }).slice(0, -1)).toEqual(named.slice(0, -1));
      expect(named.at(-1)).toMatchObject({ kind: "group", name: "Sales" });
    }
});

it("says only what is a choice, and starts with a capital whichever comes first", () => {
  expect(line({ group: sales, groups })).toBe("In Sales");
  expect(line({ computers: two })).toBe("Run on Mac mini");
  expect(line({ computers: two, folder: "acme" })).toBe("Run on Mac mini acme");
  expect(line({ folder: "acme" })).toBe("In acme");
  expect(line({ folder: "acme", group: sales, groups })).toBe("In acme in Sales");
});

it("says nothing where there is nothing to choose, or nothing is known yet", () => {
  expect(line({})).toBe("");
  expect(line({ groups: null, computers: { options: [], selected: null } })).toBe("");
  expect(line({ groups: undefined, computers: { ...two, selected: null } })).toBe("");
});

it("names a folder by its own name alone, and a path with no name of its own by all of it", () => {
  expect(folderName("/Users/a/Clients/acme")).toBe("acme");
  expect(folderName("/Users/a/Clients/A  B/")).toBe("A  B");
  expect(folderName("C:\\Users\\a\\acme")).toBe("acme");
  expect(folderName("\\\\server\\share")).toBe("share");
  expect(folderName("Clients/acme")).toBe("acme");
  expect(folderName("acme")).toBe("acme");
  expect(folderName("C:\\")).toBe("C:");
  expect(folderName("/")).toBe("/");
});
