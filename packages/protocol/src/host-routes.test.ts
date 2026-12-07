import { describe, expect, it } from "vitest";
import { browserAgentHostRoutePrefix } from "./browser-agent.js";
import {
  agentConnectionLegacyMcpPath,
  agentToolHostRoutePath,
  hostInternalRoutePaths,
  hostInternalRoutePatterns,
  hostRoute,
  runFileTransferPath,
  runnerFileRoutePaths,
} from "./index.js";

describe("Host routes", () => {
  it("shares the internal agent tools, browser agent and MCP routes", () => {
    expect(hostInternalRoutePaths.agentTools).toBe(agentToolHostRoutePath);
    expect(hostInternalRoutePaths.browserAgentPages).toBe(
      `${browserAgentHostRoutePrefix}/pages/bind`,
    );
    expect(hostInternalRoutePaths.mcp).toBe(agentConnectionLegacyMcpPath);
    expect(hostInternalRoutePaths).not.toHaveProperty("egress");
  });

  it("wildcards only parameter segments on the internal gateway allowlist", () => {
    expect(hostInternalRoutePatterns).toContain(hostInternalRoutePaths.browserCdp);
    expect(hostInternalRoutePatterns.filter((path) => path.includes("*"))).toEqual([
      "/internal/v1/browser-actions/*",
      "/internal/v1/browser-backend/*",
      "/internal/v1/browser-cdp/*",
      "/internal/v1/plugin-cache/*",
      "/internal/v1/computer-plugin-packages/*",
      "/internal/v1/runners/auxiliary/*",
      "/internal/v1/triggers/revisions/*/script",
    ]);
  });

  it("shares the Runner file paths and encodes IDs in the transfer helper", () => {
    expect(runnerFileRoutePaths).toEqual({
      attachments: "/v1/runner/attachments",
      attachmentContent: "/v1/runner/attachments/:attachmentId/content",
      fileTransfer: "/v1/runner/file-transfers/:id",
    });
    expect(hostRoute(runnerFileRoutePaths.attachmentContent, { attachmentId: "a/1" })).toBe(
      "/v1/runner/attachments/a%2F1/content",
    );
    expect(runFileTransferPath("transfer/1")).toBe("/v1/runner/file-transfers/transfer%2F1");
  });
});

describe("hostRoute", () => {
  it("returns a static path with omitted or empty parameters", () => {
    expect(hostRoute("/path/static:segment")).toBe("/path/static:segment");
    expect(hostRoute("/path", {})).toBe("/path");
  });

  it("encodes each value as one segment and supports repeated parameters", () => {
    expect(hostRoute("/files/:id/:name/:id", { id: "a/b?#%", name: "café au lait" })).toBe(
      "/files/a%2Fb%3F%23%25/caf%C3%A9%20au%20lait/a%2Fb%3F%23%25",
    );
    expect(hostRoute("/path/:segment", { segment: "" })).toBe("/path/");
  });

  it("names missing parameters and requires an own value", () => {
    expect(() => hostRoute("/files/:id")).toThrow('Missing route parameter "id"');
    expect(() => hostRoute("/files/:id/:name", { id: "123" })).toThrow(
      'Missing route parameter "name"',
    );
    expect(() => hostRoute("/files/:toString", {})).toThrow('Missing route parameter "toString"');
  });

  it("names unused parameters on both templated and static paths", () => {
    expect(() => hostRoute("/files/:id", { id: "123", extra: "file" })).toThrow(
      'Unused route parameter "extra"',
    );
    expect(() => hostRoute("/files", { id: "123" })).toThrow('Unused route parameter "id"');
  });
});
