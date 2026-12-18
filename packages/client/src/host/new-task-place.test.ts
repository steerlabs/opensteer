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

/** The line's parts in order, each after its lead; a folder by its path, as the line is given it. */
const line = (place: Partial<Parameters<typeof newTaskPlace>[0]>) =>
  newTaskPlace({ computers: one, folder: null, group: null, groups: [], ...place })
    .map(({ lead, name }) => `${lead} ${name}`)
    .join(" ");

it("says the group, the computer and the folder, in that order", () => {
  expect(line({ computers: two, folder: "/Users/a/Clients/acme", group: sales, groups })).toBe(
    "In Sales on Mac mini in /Users/a/Clients/acme",
  );
  expect(line({ computers: two, groups })).toBe("In no group on Mac mini");
});

it("says only what is a choice, and starts with a capital whichever comes first", () => {
  expect(line({ group: sales, groups })).toBe("In Sales");
  expect(line({ computers: two })).toBe("Run on Mac mini");
  expect(line({ computers: two, folder: "acme" })).toBe("Run on Mac mini in acme");
  expect(line({ folder: "acme" })).toBe("In acme");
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
