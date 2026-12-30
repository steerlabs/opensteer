import { expect, it } from "vitest";
import { accessModeOptions } from "./access-modes.js";

it("distinguishes full access from answering a task's questions", () => {
  expect(accessModeOptions.find(({ mode }) => mode === "full-access")?.description).toBe(
    "Allow commands and edits without prompts. It can still ask you a question.",
  );
});
