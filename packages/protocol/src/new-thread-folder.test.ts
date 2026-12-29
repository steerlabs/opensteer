import { newThreadFolder, ThreadFolderSchema } from "@opensteer/core";
import { expect, it } from "vitest";
import { AgentThreadStartSchema } from "./host-api.js";

it("refuses ~ for a new task's folder and says what to give instead", () => {
  for (const folder of ["~", "~/", "~/Projects/my-app", "~\\Projects\\my-app"]) {
    expect(newThreadFolder(folder)).toBeNull();
    const refused = AgentThreadStartSchema.shape.folder.safeParse(folder);
    expect(refused.error?.issues.map(({ message }) => message)).toEqual([
      "`~` isn't expanded here. Give the folder's full path, or one inside Agent home",
    ]);
  }
  expect(newThreadFolder("projects/~notes")).toBe("projects/~notes");
  expect(newThreadFolder("~notes")).toBe("~notes");
  expect(newThreadFolder("/work/my-app")).toBe("/work/my-app");
});

it("still reads the folder of a task that already works in one named ~", () => {
  expect(ThreadFolderSchema.parse("~/Projects/my-app")).toBe("~/Projects/my-app");
});
