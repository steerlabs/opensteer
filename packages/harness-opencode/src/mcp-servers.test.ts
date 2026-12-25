import { describe, expect, it } from "vitest";
import { leaveOutOpencodeMcpServers } from "./mcp-servers.js";

/** What OpenCode does with a tool: the last rule that fits it decides. */
const reaches = (
  tool: string,
  off: readonly string[],
  servers: readonly string[],
  otherwise: "allow" | "ask" = "allow",
) =>
  leaveOutOpencodeMcpServers(off, servers, otherwise).findLast(({ action }) =>
    tool.startsWith(action.slice(0, -1)),
  )?.effect ?? otherwise;

describe("the servers a task leaves out", () => {
  it("are gone with every tool, whatever characters their names have", () => {
    const servers = ["notes", "my notes.v2", "linear"];
    expect(reaches("my_notes_v2_find", ["my notes.v2"], servers)).toBe("deny");
    expect(reaches("notes_find", ["my notes.v2"], servers)).toBe("allow");
    expect(leaveOutOpencodeMcpServers([], servers, "allow")).toEqual([]);
    // One that is gone from the configuration does no harm.
    expect(leaveOutOpencodeMcpServers(["gone"], servers, "allow")).toHaveLength(1);
  });

  it("take none along whose name goes on from theirs", () => {
    const servers = ["foo", "foo_bar", "foo_bar_baz", "food"];
    expect(reaches("foo_x", ["foo"], servers)).toBe("deny");
    expect(reaches("foo_bar_x", ["foo"], servers)).toBe("allow");
    expect(reaches("food_x", ["foo"], servers)).toBe("allow");
    // As a task that asks first would treat it, not more freely.
    expect(reaches("foo_bar_x", ["foo"], servers, "ask")).toBe("ask");
    const nested = ["foo", "foo_bar_baz"];
    expect(reaches("foo_x", nested, servers)).toBe("deny");
    expect(reaches("foo_bar_x", nested, servers)).toBe("allow");
    expect(reaches("foo_bar_baz_x", nested, servers)).toBe("deny");
  });
});
