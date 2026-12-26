import type { ComputerFolder } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import { fromAgentHome } from "./parts/server-source.js";
import { partsFromAgentHome } from "./plugin-publisher.js";

const home = { computerId: "rnr_home", path: "/Users/sam/Opensteer" } as unknown as ComputerFolder;

describe("a folder an agent names to publish", () => {
  it("is the same by its full path as from Agent home", () => {
    expect(fromAgentHome(home, "apps/light")).toBe("apps/light");
    expect(fromAgentHome(home, "/Users/sam/Opensteer/apps/light")).toBe("apps/light");
    const windows = { ...home, path: "C:\\Users\\sam\\Opensteer" };
    expect(fromAgentHome(windows, "C:\\Users\\sam\\Opensteer\\apps\\light")).toBe("apps/light");
  });

  it.each([
    ".",
    "./",
    "./.",
    "",
    "light/..",
    home.path,
    `${home.path}/`,
    `${home.path}/.`,
    `${home.path}/light/..`,
  ])("is never Agent home itself, written as '%s'", (path) => {
    const start = { kind: "start", targetDeviceId: "rnr_other", start: "node ." };
    for (const parts of [
      { sandbox: { path } },
      { pages: { path } },
      { server: { ...start, source: path } },
      { server: { kind: "launch", source: path } },
    ])
      expect(() => partsFromAgentHome(home, { parts } as never)).toThrow("Agent home itself");
    // Another computer's folder is no part of Agent home, whatever it is called there.
    const server = { ...start, source: path, sourceOnTarget: true };
    expect(partsFromAgentHome(home, { parts: { server } } as never)).toEqual({ server });
  });
  it.each(["/srv/site", "/Users/sam/Opensteer-old/x"])(
    "is refused outside Agent home: %s",
    (path) => expect(() => fromAgentHome(home, path)).toThrow("outside Agent home"),
  );
  it("is never resolved through a link's parent", () =>
    expect(() => fromAgentHome(home, "/Users/sam/Opensteer/link/../pages")).toThrow('".."'));

  it("is counted from Agent home in every part, but not on another computer", () => {
    const inside = "/Users/sam/Opensteer/light";
    expect(
      partsFromAgentHome(home, {
        parts: { sandbox: { path: inside }, pages: { path: inside } },
      } as never),
    ).toEqual({ sandbox: { path: "light" }, pages: { path: "light" } });
    const server = { kind: "start", targetDeviceId: "rnr_other", source: inside, start: "node ." };
    const source = (extra: object) =>
      partsFromAgentHome(home, { parts: { server: { ...server, ...extra } } } as never).server;
    expect(source({})).toMatchObject({ source: "light" });
    expect(source({ sourceOnTarget: true })).toMatchObject({ source: inside });
  });
});
