import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import {
  defaultSignedHelperRun,
  signedHelperSignaturePolicy,
  verifyBundledSignedHelperSignature,
} from "./signed-helper.js";

const codesign = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async () => {
  const { promisify } = await import("node:util");
  return { execFile: Object.assign(vi.fn(), { [promisify.custom]: codesign }) };
});

it("rechecks sealed resources even when the helper executable and plist are unchanged", async () => {
  const app = await mkdtemp(path.join(tmpdir(), "signed-helper-"));
  try {
    const contents = path.join(app, "Contents");
    const resource = path.join(contents, "Resources", "asset");
    await mkdir(path.join(contents, "MacOS"), { recursive: true });
    await mkdir(path.dirname(resource));
    await writeFile(path.join(contents, "Info.plist"), "plist");
    await writeFile(path.join(contents, "MacOS", "Helper"), "executable");
    await writeFile(resource, "sealed");
    codesign.mockImplementation(async (_file: string, args: string[]) => {
      if (args[0] === "--verify" && (await readFile(resource, "utf8")) !== "sealed") {
        throw new Error("sealed resource changed");
      }
      return { stdout: "", stderr: "Identifier=test.helper\nSignature=adhoc\nCDHash=1234" };
    });
    const verify = () =>
      verifyBundledSignedHelperSignature(
        defaultSignedHelperRun,
        app,
        {
          bundleId: "test.helper",
          executableName: "Helper",
          label: "Helper",
          requirement: () => "",
        },
        signedHelperSignaturePolicy(null),
      );
    await verify();
    await writeFile(resource, "modified");
    await expect(verify()).rejects.toThrow("sealed resource changed");
  } finally {
    await rm(app, { recursive: true, force: true });
  }
});
