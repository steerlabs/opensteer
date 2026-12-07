import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, constants as fsConstants } from "node:fs";
import { link, lstat, open, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { parseHostConfig } from "@opensteer/config";
import { noFollowFlag, syncDirectory } from "@opensteer/shared/privateFiles";
import { RunnerIdSchema } from "@opensteer/core";
import {
  DeploymentArchiveNeedsUpdateError,
  adoptDeployment,
  exportDeployment,
} from "./deployment-transfer.js";

const usage = `Usage, with the Host's own configuration in the environment:
  deployment-transfer export --output <file|-> [--quiesced] [--agent-home <dir>]
  deployment-transfer adopt --input <file|-> --kind change|restore
      [--promote-runner <runnerId>] [--agent-home <dir>] [--credential-key-out <file>]

export writes this Home's plaintext archive. adopt runs before the Host first starts on this
computer, into its empty database and folders. A summary goes to stderr as one JSON line.
Exit 3: the archive needs a newer Opensteer ("Update Opensteer on this computer").`;

/**
 * Writes a file that appears at `path` only once it is complete and on disk: `write` fills a
 * private temporary file beside it, which is synced and then linked into place. A failure leaves
 * nothing at `path`, and an existing `path` is never replaced.
 */
export async function writeFileWhole<Result>(
  path: string,
  write: (output: Writable) => Promise<Result>,
): Promise<Result> {
  const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (existing) throw new Error(`${path} already exists`);
  const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}.partial`);
  const output = createWriteStream(temporary, { flags: "wx", mode: 0o600 });
  try {
    const result = await write(output);
    const handle = await open(temporary, fsConstants.O_RDONLY | noFollowFlag());
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    // A link, not a rename: it refuses a file that appeared at `path` meanwhile.
    await link(temporary, path);
    await rm(temporary);
    await syncDirectory(dirname(path));
    return result;
  } finally {
    output.destroy();
    await rm(temporary, { force: true });
  }
}

/** Exit status: 0 done, 1 failed, 2 usage, 3 update this computer's Opensteer first. */
export async function deploymentTransferMain(
  argv: readonly string[],
  environment: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const [command, ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    options: {
      output: { type: "string" },
      input: { type: "string" },
      quiesced: { type: "boolean", default: false },
      kind: { type: "string" },
      "promote-runner": { type: "string" },
      "agent-home": { type: "string" },
      "credential-key-out": { type: "string" },
      help: { type: "boolean", default: false },
    },
    strict: true,
  });
  if (values.help || (command !== "export" && command !== "adopt")) {
    process.stderr.write(`${usage}\n`);
    return values.help ? 0 : 2;
  }
  const config = parseHostConfig(environment);
  if (command === "export") {
    if (!values.output) {
      process.stderr.write(`${usage}\n`);
      return 2;
    }
    const write = (output: Writable) =>
      exportDeployment(config, output, {
        quiesced: values.quiesced,
        ...(values["agent-home"] ? { agentHome: values["agent-home"] } : {}),
      });
    const result =
      values.output === "-"
        ? await write(process.stdout)
        : await writeFileWhole(values.output, write);
    process.stderr.write(
      `${JSON.stringify({ archiveId: result.manifest.archiveId, ...result.report })}\n`,
    );
    return 0;
  }
  if (!values.input || (values.kind !== "change" && values.kind !== "restore")) {
    process.stderr.write(`${usage}\n`);
    return 2;
  }
  try {
    const result = await adoptDeployment(
      config,
      values.input === "-" ? process.stdin : createReadStream(values.input),
      {
        kind: values.kind,
        ...(values["promote-runner"]
          ? { promoteRunnerId: RunnerIdSchema.parse(values["promote-runner"]) }
          : {}),
        ...(values["agent-home"] ? { agentHome: values["agent-home"] } : {}),
        ...(values["credential-key-out"] ? { credentialKeyOut: values["credential-key-out"] } : {}),
      },
    );
    process.stderr.write(
      `${JSON.stringify({ archiveId: result.manifest.archiveId, ...result.adoption })}\n`,
    );
    return 0;
  } catch (error) {
    if (error instanceof DeploymentArchiveNeedsUpdateError) {
      process.stderr.write(`${error.message}\n`);
      return 3;
    }
    throw error;
  }
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  deploymentTransferMain(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(
        `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
      );
      process.exitCode = 1;
    },
  );
}
