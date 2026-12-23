import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { hostApiVersion, interfaceEpoch } from "../packages/deployment-authority/src/authority.js";
import { UiBuildStampSchema, uiBuildStampPath } from "../packages/protocol/src/ui-builds.js";
import {
  interfaceStamp,
  interfaceStampPath,
  writeInterfaceStamp,
} from "../scripts/interface-stamp.mjs";

it("reads the interface epoch and Host API version from the source tree it builds", () => {
  expect(interfaceStampPath).toBe(uiBuildStampPath);
  expect(interfaceStamp(resolve(import.meta.dirname, ".."))).toMatchObject({
    interfaceEpoch,
    hostApiVersion,
  });
});

it("stamps a build with the upstream revision its source is based on", async () => {
  const root = await mkdtemp(join(tmpdir(), "opensteer-interface-stamp-"));
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
      {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      },
    ).trim();
  const commit = async (file: string) => {
    await writeFile(join(root, file), file);
    git("add", file);
    git("commit", "-q", "-m", file);
    return git("rev-parse", "HEAD");
  };
  try {
    await mkdir(join(root, "packages/deployment-authority/src"), { recursive: true });
    await writeFile(
      join(root, "packages/deployment-authority/src/authority.ts"),
      "export const hostApiVersion = 81;\nexport const interfaceEpoch = 3;\nexport const desktopBridgeVersion = 5;\n",
    );
    // Outside Git, the revision is unknown.
    expect(interfaceStamp(root)).toEqual({
      desktopBridgeVersion: 5,
      interfaceEpoch: 3,
      hostApiVersion: 81,
      sourceRevision: null,
    });

    git("init", "-q", "-b", "main");
    git("add", "packages");
    const upstream = await commit("upstream");
    git("switch", "-q", "-c", "custom");
    const custom = await commit("custom");
    // Until the clone records the Home's revision, the revision is unknown.
    expect(interfaceStamp(root).sourceRevision).toBeNull();
    vi.stubEnv("OPENSTEER_INTERFACE_BASE", upstream);
    expect(interfaceStamp(root).sourceRevision).toBe(upstream);

    expect(interfaceStamp(root).customRevision).toBe(custom);
    await writeFile(join(root, "custom"), "unsaved");
    expect(interfaceStamp(root).customRevision).toBeUndefined();
    git("restore", "custom");

    // The Home moves on and the update fetches its revision: until the source is rebased onto
    // it, the build is made from the earlier one.
    git("switch", "-q", "main");
    const next = await commit("next");
    git("switch", "-q", "custom");
    vi.stubEnv("OPENSTEER_INTERFACE_BASE", next);
    expect(interfaceStamp(root).sourceRevision).toBe(upstream);
    git("rebase", "-q", next);
    expect(interfaceStamp(root).sourceRevision).toBe(next);

    writeInterfaceStamp(root, root);
    expect(
      UiBuildStampSchema.parse(JSON.parse(await readFile(join(root, uiBuildStampPath), "utf8"))),
    ).toEqual({
      desktopBridgeVersion: 5,
      interfaceEpoch: 3,
      hostApiVersion: 81,
      sourceRevision: next,
      customRevision: git("rev-parse", "HEAD"),
    });
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
