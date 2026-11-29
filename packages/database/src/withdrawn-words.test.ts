import { describe, expect, it } from "vitest";
import { chatTasksWithdrawnMessage, tasksWithdrawnMessage } from "./resource-access.js";

/** A refusal reaches a person through a task's transcript in plain words. */
describe("the words a refusal of tasks uses", () => {
  it("says tasks can no longer be started, for a connected agent and for a chat", () => {
    expect(tasksWithdrawnMessage).toBe("This connected agent may no longer start tasks.");
    expect(chatTasksWithdrawnMessage).toBe("This chat may no longer start tasks.");
  });
});
