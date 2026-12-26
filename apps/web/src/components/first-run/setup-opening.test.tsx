// @vitest-environment happy-dom
import { createId } from "@opensteer/core";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it } from "vitest";
import { rememberSetupStep } from "./setup-memory.js";
import { SetupOpening } from "./setup-opening.js";

afterEach(() => localStorage.clear());

it("waits on the question setup opens on", () => {
  const id = createId("deployment");
  const opening = (onThisComputer: boolean) =>
    renderToStaticMarkup(<SetupOpening deployment={{ id, onThisComputer }} />);
  expect(opening(true)).toContain("What can agents use on this computer?");
  // Left at the AI, it opens there again. Off this computer the AI is the only step.
  rememberSetupStep(id, "ai");
  expect(opening(true)).toContain("Which AI should your agents use?");
  expect(opening(false)).toContain("Which AI should your agents use?");
  expect(renderToStaticMarkup(<SetupOpening />)).toContain("Which AI should your agents use?");
});
