import type { ComputerFolder } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import { fromAgentHome } from "./parts/server-source.js";
import { partsFromAgentHome } from "./plugin-publisher.js";

const home = { computerId: "rnr_home", path: "/Users/sam/Opensteer" } as unknown as ComputerFolder;

describe("a folder an agent names to publish", () => {
  it("is the same by its full path as from Agent home", () => {
    expect(fromAgentHome(home, "apps/light")).toBe("apps/light");
    expect(fromAgentHome(home, "/Users/sam/Opensteer/apps/light")).toBe("apps/light");
    expect(fromAgentHome(home, "/Users/sam/Opensteer")).toBe(".");
    const windows = { ...home, path: "C:\\Users\\sam\\Opensteer" };
    expect(fromAgentHome(windows, "C:\\Users\\sam\\Opensteer\\apps\\light")).toBe("apps/light");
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
