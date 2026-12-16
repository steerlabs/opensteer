import { expect, it } from "vitest";
import { sessionToolMetadata } from "./session-tool-metadata.js";

it("advertises only the current session's MCP servers on Antigravity releases with lazy discovery", () => {
  const name = "Antigravity ACP Server";
  const servers = [{ name: "opensteer" }];
  for (const version of ["1.5.26", "agy_acp_server_1.5.31", "1.6.0"]) {
    expect(sessionToolMetadata({ name, version }, servers)).toEqual({
      antigravity: { eagerMcpServers: ["opensteer"] },
    });
  }
  for (const version of ["1.5.25", "unknown", "1.5"])
    expect(sessionToolMetadata({ name, version }, servers)).toBeUndefined();
  expect(sessionToolMetadata({ name: "Other", version: "3.0.0" }, servers)).toBeUndefined();
  expect(sessionToolMetadata({ name, version: "1.5.31" }, [])).toBeUndefined();
  expect(sessionToolMetadata(undefined, servers)).toBeUndefined();
});
