import { expect, it, vi } from "vitest";
import { harnessMinimumVersion } from "../packages/core/src/harness-catalog.js";
import { containerClaudeUpdate } from "../scripts/container-claude.js";
import { compareStableVersions } from "../scripts/engines.js";
import pin from "../deploy/container/claude-code.json" with { type: "json" };

const digest = Buffer.alloc(64, 2);
const fakeRegistry = (version: string, broken?: "name" | "version" | "digest") =>
  vi.fn(async (input: string | URL | Request) => {
    const [scope, packageName] = new URL(String(input)).pathname.slice(1).split("/");
    const arm = packageName?.endsWith("-arm64");
    return Response.json({
      name: arm && broken === "name" ? "unexpected" : `${scope}/${packageName}`,
      version: arm && broken === "version" ? "1.0.0" : version,
      dist: {
        integrity:
          arm && broken === "digest" ? "sha512-junk" : "sha512-" + digest.toString("base64"),
      },
    });
  });

it("keeps the container at or above the adapter minimum and pins both Linux artifacts", () => {
  expect(
    compareStableVersions(pin.version, harnessMinimumVersion("claude")),
  ).toBeGreaterThanOrEqual(0);
  for (const hash of [pin.sha512.arm64, pin.sha512.x64]) expect(hash).toMatch(/^[0-9a-f]{128}$/u);
});

it("resolves one release for both Linux targets and never lowers an existing pin", async () => {
  const request = fakeRegistry("2.2.0");
  expect(await containerClaudeUpdate("2.1.0", request)).toEqual({
    version: "2.2.0",
    sha512: { arm64: digest.toString("hex"), x64: digest.toString("hex") },
  });
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    "https://registry.npmjs.org/@anthropic-ai/claude-code/latest",
    "https://registry.npmjs.org/@anthropic-ai/claude-code-linux-x64/2.2.0",
    "https://registry.npmjs.org/@anthropic-ai/claude-code-linux-arm64/2.2.0",
  ]);
  expect(await containerClaudeUpdate("2.2.0", request)).toBeUndefined();
  expect(await containerClaudeUpdate("2.3.0", request)).toBeUndefined();
  expect(request).toHaveBeenCalledTimes(5);
});

it.each(["name", "version", "digest"] as const)(
  "rejects a mismatched platform %s",
  async (broken) => {
    await expect(containerClaudeUpdate("2.1.0", fakeRegistry("2.2.0", broken))).rejects.toThrow();
  },
);
