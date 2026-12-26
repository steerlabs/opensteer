// @vitest-environment happy-dom
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import webConfig from "../vite.config.js";
import { markStandardInterface } from "./standard-interface.js";

const revision = "a".repeat(40);
const base = "b".repeat(40);
const web = "https://home.example.com/";
const desktop = "app://opensteer/";

/** What the build of `command` with these variables says of itself in the page's own code. */
async function built(command: "build" | "serve", variables: Record<string, string>) {
  vi.stubEnv("OPENSTEER_SOURCE_REVISION", undefined);
  vi.stubEnv("OPENSTEER_INTERFACE_BASE", undefined);
  for (const [name, value] of Object.entries(variables)) vi.stubEnv(name, value);
  const { define } = await webConfig({
    command,
    mode: command === "build" ? "production" : "development",
  });
  return JSON.parse(define!["import.meta.env.OPENSTEER_STANDARD_INTERFACE"] as string) as string;
}

/** Whether a page of that build trusts its surfaces' promises, at `url` and as the Host marked it. */
function trusts(built: string, url: string, hostMark?: string): boolean {
  const page = document.documentElement;
  if (hostMark) page.setAttribute("data-custom-interface", hostMark);
  vi.stubGlobal("location", new URL(url));
  vi.stubEnv("OPENSTEER_STANDARD_INTERFACE", built);
  markStandardInterface();
  return page.hasAttribute("data-standard-interface");
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  document.documentElement.removeAttribute("data-custom-interface");
  document.documentElement.removeAttribute("data-standard-interface");
});

const release = { OPENSTEER_SOURCE_REVISION: revision };
const withBase = { OPENSTEER_INTERFACE_BASE: base };
const homeUi = "app://home-ui-0192f4a1-0000-4000-8000-000000000001/";

describe("the interface that trusts its surfaces' promises", () => {
  it("does not change the shared scripts just because the release id changed", async () => {
    expect(await built("build", release)).toEqual(
      await built("build", { OPENSTEER_SOURCE_REVISION: base }),
    );
  });

  it.each([
    ["shipped desktop", "build", release, desktop, undefined, true],
    ["shipped web", "build", release, web, undefined, true],
    ["a person's build that names its base", "build", withBase, web, undefined, false],
    ["a person's build that names nothing", "build", {}, web, undefined, false],
    ["one that names both", "build", { ...release, ...withBase }, web, undefined, false],
    ["one the Home serves, even from a release", "build", release, web, "uib_1.0", false],
    ["one Desktop serves, even from a release", "build", release, homeUi, undefined, false],
    ["dev", "serve", {}, "http://localhost:43110/", undefined, false],
    ["dev that names a base", "serve", withBase, "http://localhost:43110/", undefined, false],
    [
      "a revision that is none",
      "build",
      { OPENSTEER_SOURCE_REVISION: "main" },
      web,
      undefined,
      false,
    ],
  ] as const)("%s", async (_name, command, variables, url, hostMark, trusted) => {
    expect(trusts(await built(command, variables), url, hostMark)).toBe(trusted);
  });

  it("is the only one the stylesheets trust, so a missing mark trusts nothing", () => {
    const rules = readdirSync(import.meta.dirname, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".css"))
      .flatMap((file) => [
        ...readFileSync(path.join(import.meta.dirname, file), "utf8")
          .replace(/\/\*[\s\S]*?\*\//gu, "")
          .matchAll(/([^{};]*)\{[^{}]*--solid-holds:\s*([^;]*);/gu),
      ])
      .map(([, selector, value]) => [selector!.trim(), value!.trim()]);
    expect(rules).toEqual([["html[data-standard-interface]", "yes"]]);
  });
});
