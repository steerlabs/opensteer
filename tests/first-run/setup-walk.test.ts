import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { setupSteps } from "../../apps/web/src/components/first-run/setup-memory.js";
import { phoneStepTitle, setupMoves } from "./setup-walk.js";

/*
 * The first-run journey's walk through setup, held to the steps it walks: each title it waits
 * for is a step's own title, each move it makes is a button that step draws, and they come in the
 * order a Mac's setup has them. A step renamed, or a move it no longer offers, fails here and not
 * in the VM.
 */

const web = path.resolve(import.meta.dirname, "../../apps/web/src/components");
const source = (file: string) => readFileSync(path.join(web, file), "utf8");

/** Each setup step a Mac shows, its component, and how its move is drawn there. */
const steps = [
  {
    id: "permissions",
    file: "devices/home-setup-step.tsx",
    title: "What can agents use on this computer?",
    draws: (move: string, text: string) => text.includes(`"${move}"`),
  },
  {
    id: "permissions",
    file: "first-run/computer-use-step.tsx",
    title: "Allow Computer Use",
    draws: (move: string, text: string) => text.includes(move),
  },
  {
    id: "ai",
    file: "first-run/setup-ai-step.tsx",
    title: "Which AI should your agents use?",
    // The footer's own Skip, offered when the step passes it `onSkip`, under the step's label.
    draws: (move: string, text: string) =>
      /onSkip=\{(?!undefined\b)[^}]+\}/u.test(text) && text.includes(`skipLabel="${move}"`),
  },
] as const;

describe("the first-run journey's walk through setup", () => {
  it("knows every step before Home, in a Mac's order", () => {
    expect(setupSteps(true)).toEqual([...new Set(steps.map(({ id }) => id))]);
    expect(Object.keys(setupMoves)).toEqual(steps.map(({ title }) => title));
  });

  it("reads the step's title by the class the setup frame gives it", () => {
    expect(source("first-run/setup-frame.tsx")).toContain('className="setup-frame__title"');
    expect(readFileSync(path.resolve(import.meta.dirname, "remote.ts"), "utf8")).toContain(
      'document.querySelector(".setup-frame__title, .add-device-card__title")',
    );
  });

  it("ends on the New task page's phone card, by its own title and class", () => {
    const cards = source("home/add-device-cards.tsx");
    expect(cards).toContain(`title: "${phoneStepTitle}"`);
    expect(cards).toContain('className="add-device-card__title"');
  });

  for (const step of steps)
    it(`waits for "${step.title}" and makes a move it draws`, () => {
      const text = source(step.file);
      expect(text).toMatch(new RegExp(`title ?= ?"${step.title.replace("?", "\\?")}"`, "u"));
      const move = setupMoves[step.title];
      expect(move).toBeDefined();
      expect(step.draws(move!, text), `"${step.title}" draws no "${move}"`).toBe(true);
    });
});
