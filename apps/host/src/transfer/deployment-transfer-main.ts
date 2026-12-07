import { constants as fsConstants, createReadStream, createWriteStream } from "node:fs";
import { open } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { parseHostConfig } from "@opensteer/config";
import { OpensteerError, RunnerIdSchema } from "@opensteer/core";
import { noFollowFlag } from "@opensteer/shared/privateFiles";
import {
  DeploymentArchiveNeedsUpdateError,
  adoptDeployment,
  exportDeployment,
} from "./deployment-transfer.js";

const usage = `Usage, with the Host's own configuration in the environment:
  deployment-transfer export --output <file|-> [--quiesced] [--agent-home <dir>]
  deployment-transfer adopt --input <file|-> --kind change|restore
      [--promote-runner <runnerId>] [--agent-home <dir>] [--credential-key-out <file>]
      [--transfer-id <id> (--completion-token-file <0600-file> | --completion-token <token>)]

export writes this Home's plaintext archive. adopt runs before the Host first starts on this
computer, into its empty database and folders. A summary goes to stderr as one JSON line.
Exit 3: the archive needs a newer Opensteer ("Update Opensteer on this computer").`;

async function readCompletionTokenFile(path: string): Promise<string> {
  const handle = await open(path, fsConstants.O_RDONLY | noFollowFlag());
  try {
    const stat = await handle.stat();
    if (!stat.isFile())
      throw new OpensteerError({
        code: "bad_request",
        message: "The completion token path must be a regular file",
      });
    if (process.platform !== "win32" && (stat.mode & 0o077) !== 0)
      throw new OpensteerError({
        code: "bad_request",
        message: "The completion token file must be readable only by its owner (mode 0600)",
      });
    const token = (await handle.readFile("utf8")).trim();
    if (!token)
      throw new OpensteerError({
        code: "bad_request",
        message: "The completion token file is empty",
      });
    return token;
  } finally {
    await handle.close();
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
      "transfer-id": { type: "string" },
      "completion-token": { type: "string" },
      "completion-token-file": { type: "string" },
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
    const output =
      values.output === "-"
        ? process.stdout
        : createWriteStream(values.output, { flags: "wx", mode: 0o600 });
    const result = await exportDeployment(config, output, {
      quiesced: values.quiesced,
      ...(values["agent-home"] ? { agentHome: values["agent-home"] } : {}),
    });
    process.stderr.write(
      `${JSON.stringify({ archiveId: result.manifest.archiveId, ...result.report })}\n`,
    );
    return 0;
  }
  if (!values.input || (values.kind !== "change" && values.kind !== "restore")) {
    process.stderr.write(`${usage}\n`);
    return 2;
  }
  const hasTransferId = values["transfer-id"] !== undefined;
  const hasTokenFlag = values["completion-token"] !== undefined;
  const hasTokenFile = values["completion-token-file"] !== undefined;
  if (
    (hasTokenFlag && hasTokenFile) ||
    hasTransferId !== (hasTokenFlag || hasTokenFile)
  ) {
    process.stderr.write(`${usage}\n`);
    return 2;
  }
  const completion = hasTransferId
    ? {
        transferId: values["transfer-id"]!.trim(),
        completionToken: hasTokenFile
          ? await readCompletionTokenFile(values["completion-token-file"]!)
          : values["completion-token"]!.trim(),
      }
    : undefined;
  if (completion && (!completion.transferId || !completion.completionToken)) {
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
        ...(completion ? { completion } : {}),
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
