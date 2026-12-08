import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArchiveFormatError, SealedArchiveError } from "@opensteer/deployment-archive";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  adoptFailureExitCode,
  deploymentTransferMain,
  writeFileWhole,
} from "./deployment-transfer-main.js";
import { DeploymentArchiveNeedsUpdateError } from "./deployment-transfer.js";

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "opensteer-transfer-main-"));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

const writeText = (text: string) => (output: NodeJS.WritableStream) =>
  new Promise<string>((resolve, reject) => {
    output.on("error", reject);
    output.end(text, () => resolve(text));
  });

it("puts the file in place, private, only once it is complete", async () => {
  const path = join(directory, "home.osarchive");
  await expect(writeFileWhole(path, writeText("archive"))).resolves.toBe("archive");
  expect(await readFile(path, "utf8")).toBe("archive");
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  expect(await readdir(directory)).toEqual(["home.osarchive"]);
});

it("leaves nothing at the final name when the export fails", async () => {
  const path = join(directory, "home.osarchive");
  await expect(
    writeFileWhole(path, async (output) => {
      output.write("half an archive");
      throw new Error("pg_dump failed");
    }),
  ).rejects.toThrow("pg_dump failed");
  expect(await readdir(directory)).toEqual([]);
});

it("never replaces an existing file", async () => {
  const path = join(directory, "home.osarchive");
  await writeFile(path, "mine");
  await expect(writeFileWhole(path, writeText("archive"))).rejects.toThrow(/already exists/u);
  expect(await readFile(path, "utf8")).toBe("mine");
});

it("tells an archive that didn't authenticate apart from one that needs an update", () => {
  expect(adoptFailureExitCode(new SealedArchiveError("altered"))).toBe(4);
  expect(adoptFailureExitCode(new ArchiveFormatError("not an archive"))).toBe(4);
  expect(adoptFailureExitCode(new DeploymentArchiveNeedsUpdateError("newer"))).toBe(3);
  expect(adoptFailureExitCode(new Error("disk"))).toBeNull();
});

it("requires --from-epoch whenever a transfer completion token is provided", async () => {
  const tokenFile = join(directory, "completion.token");
  await writeFile(tokenFile, "otc_test\n", { mode: 0o600 });
  const env: NodeJS.ProcessEnv = {
    OPENSTEER_AUTH_SECRET: "identity-secret-that-is-at-least-thirty-two-bytes",
    OPENSTEER_DEPLOYMENT_KIND: "personal",
    OPENSTEER_BIND_ADDRESS: "127.0.0.1",
    OPENSTEER_PORT: "4310",
    OPENSTEER_CANONICAL_ORIGIN: "http://127.0.0.1:4310",
    OPENSTEER_LOCAL_OWNER_CLAIM_TOKEN: "a".repeat(32),
    OPENSTEER_HOST_DATA_DIR: join(directory, "data"),
    OPENSTEER_DATABASE_URL: "postgres://localhost:5432/unused",
    OPENSTEER_POSTGRES_BIN_DIR: directory,
    OPENSTEER_AGENT_HOME: join(directory, "agent-home"),
  };
  const originalWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    expect(
      await deploymentTransferMain(
        [
          "adopt",
          "--input",
          join(directory, "missing.osarchive"),
          "--unauthenticated-plain-archive",
          "--kind",
          "restore",
          "--transfer-id",
          "dtr_1",
          "--completion-token-file",
          tokenFile,
        ],
        env,
      ),
    ).toBe(2);
  } finally {
    process.stderr.write = originalWrite;
  }
});
