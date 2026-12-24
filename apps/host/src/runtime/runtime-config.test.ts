import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostConfig } from "@opensteer/config";
import { afterEach, describe, expect, it } from "vitest";
import { createHostRuntime, hostAppRealOrigins } from "./runtime.js";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

describe("Host runtime configuration", () => {
  it("gives apps their own origins on a loopback Home and on a networked Home with a suffix", () => {
    expect(hostAppRealOrigins({ exposure: "loopback" })).toBe(true);
    expect(hostAppRealOrigins({ exposure: "networked" })).toBe(false);
    expect(
      hostAppRealOrigins({ exposure: "networked", appHostSuffix: "cc-1234.apps.example.net" }),
    ).toBe(true);
  });
  it("gives apps their own origins on a Cloud Computer's Home, which a Connect route reaches", () => {
    expect(
      hostAppRealOrigins({
        exposure: "networked",
        managedHome: {
          accountOrigin: new URL("https://accounts.example.test"),
          cloudComputerId: "cc_1",
          generation: 1,
          oidc: { clientId: "id", clientSecret: "secret" },
        },
      }),
    ).toBe(true);
  });
  it("rejects an invalid configuration before creating local state", async () => {
    const parent = mkdtempSync(join(tmpdir(), "opensteer-invalid-runtime-"));
    temporaryDirectories.push(parent);
    const dataDirectory = join(parent, "must-not-be-created");

    await expect(
      createHostRuntime({
        canonicalOrigin: new URL("http://127.0.0.1:4310"),
        dataDirectory,
        exposure: "networked",
      } as unknown as HostConfig),
    ).rejects.toThrow(/A networked Personal Host requires its public canonical origin/u);
    expect(existsSync(dataDirectory)).toBe(false);
  });
});
