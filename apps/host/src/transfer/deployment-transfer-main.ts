import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, constants as fsConstants } from "node:fs";
import { link, lstat, open, readFile, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { Writable } from "node:stream";
import { text } from "node:stream/consumers";
import { parseArgs } from "node:util";
import { z } from "zod";
import { parseHostConfig } from "@opensteer/config";
import { TransferCopyOfferSchema } from "@opensteer/control-plane-protocol/main-computer-completion";
import { OpensteerError, RunnerIdSchema } from "@opensteer/core";
import { ArchiveFormatError, SealedArchiveError } from "@opensteer/deployment-archive";
import { noFollowFlag, syncDirectory } from "@opensteer/shared/privateFiles";
import { startedDirectly } from "@opensteer/shared/processControl";
import {
  DeploymentArchiveNeedsUpdateError,
  adoptDeployment,
  checkDeploymentUpdate,
  exportDeployment,
  prepareRestoredDeployment,
} from "./deployment-transfer.js";
import { homeMigrationNames } from "../runtime/home-migrations.js";
import { receiveCopies, receiveHostCopy } from "./arrived-copies.js";
import { serveDump } from "./dump-reader.js";
import { prepareOwnTables } from "./own-tables.js";

const usage = `Usage, with the Host's own configuration in the environment:
  deployment-transfer migration-names
  deployment-transfer check-update
  deployment-transfer restored [--epoch <n> --host-credential-file <0600-file> [--snapshot-created-at <iso-time>]
      | --transfer-id <id> --completion-token-file <0600-file> --from-epoch <n>
        --connect-generation <n>]
  deployment-transfer receive --into <folder> [--agent-home <dir>]
  deployment-transfer prepare --into <folder>
  deployment-transfer read-dump --from <folder>
  deployment-transfer export --output <file|-> [--quiesced] [--agent-home <dir>]
  deployment-transfer adopt --input <file|->
      (--data-key-file <file> | --unauthenticated-plain-archive)
      [--promote-runner <runnerId>] [--agent-home <dir>] [--credential-key-out <file>]
      [--arrived <folder>] [--tables <folder>] [--reading <folder>] [--transfer-id <id> (--completion-token-file <0600-file> | --completion-token <token>)
       --from-epoch <n>]

restored readies a database that came back from a backup, before its Host starts; a Cloud
Computer's takes the epoch and credential its Account gave it. The copy a Mac kept of a Home that
moved away takes the transfer its Account opened for it; after a failure, start from a fresh copy.
Repeat any other until it exits 0.
receive brings the Home's own files of a move into a folder here while the person still works on the
old computer. It reads the offer of the move's copies as JSON from stdin, and goes on where it stopped
when it is run again. adopt then takes them from there: --arrived. With --agent-home it brings Agent
home too, beside that folder, where the main computer's Runner puts it in place after adopt.
prepare makes the tables of this Opensteer ready in a folder of this version's own, while a move's
files still travel: adopt then has them at once, with --tables. The rows of an archive's database go
into them.
read-dump reads the archive's database for an adopt that names the same folder with --reading. It needs
that folder alone, read-only, and answers until it is ended. A Cloud Computer's adopt always has one.
export writes this Home's plaintext archive. adopt runs before the Host first starts on this
computer, into its empty database and folders, and takes only an archive written after its Home
was sealed for a move. It takes a sealed archive and the file holding its data key (32 bytes,
base64) handed over through the Opensteer account; nothing proves where a plain archive came from,
so adopting one takes --unauthenticated-plain-archive. A summary goes to stderr as one JSON
line.
Exit 3: the archive needs a newer Opensteer ("Update Opensteer on this computer").
Exit 4: the archive did not authenticate under its key, or is not an archive: nothing was placed,
and a fresh download of it may go through.
Exit 6: the disk is full. Exit 8: nobody offers the copies at the old address now; what arrived stays.
Exit 7: Agent home has no place here now, as when the disk it is on is not connected.`;

async function readSecretFile(path: string, name: string): Promise<string> {
  const handle = await open(path, fsConstants.O_RDONLY | noFollowFlag());
  try {
    const stat = await handle.stat();
    if (!stat.isFile())
      throw new OpensteerError({
        code: "bad_request",
        message: `The ${name} path must be a regular file`,
      });
    if (process.platform !== "win32" && (stat.mode & 0o077) !== 0)
      throw new OpensteerError({
        code: "bad_request",
        message: `The ${name} file must be readable only by its owner (mode 0600)`,
      });
    const token = (await handle.readFile("utf8")).trim();
    if (!token)
      throw new OpensteerError({
        code: "bad_request",
        message: `The ${name} file is empty`,
      });
    return token;
  } finally {
    await handle.close();
  }
}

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
    // The stream may still be opening its file: the partial is removed only once it has closed,
    // or a failed export would leave one the open made a moment later.
    await new Promise<void>((resolve) => {
      if (output.closed) resolve();
      else output.once("close", () => resolve());
      output.destroy();
    });
    await rm(temporary, { force: true });
  }
}

/** The archive's data key as the account hands it over: 32 bytes in base64 or base64url. */
async function readDataKey(path: string): Promise<Buffer> {
  const encoded = (await readFile(path, "utf8")).trim();
  if (!/^(?:[A-Za-z0-9+/]{43}=|[A-Za-z0-9_-]{43})$/u.test(encoded))
    throw new Error("The data key file must hold 32 bytes in base64 form");
  const key = Buffer.from(encoded.replaceAll("-", "+").replaceAll("_", "/"), "base64");
  if (key.byteLength !== 32) throw new Error("The data key file must hold 32 bytes in base64 form");
  return key;
}

/** Why an adoption failed, as its exit status says it; null for an ordinary failure (exit 1). */
export function adoptFailureExitCode(error: unknown): 3 | 4 | null {
  if (error instanceof DeploymentArchiveNeedsUpdateError) return 3;
  if (error instanceof SealedArchiveError || error instanceof ArchiveFormatError) return 4;
  return null;
}

/**
 * Exit status: 0 done, 1 failed, 2 usage, 3 update this computer's Opensteer first, 4 the archive
 * did not authenticate.
 */
export async function deploymentTransferMain(
  argv: readonly string[],
  environment: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const [command, ...rest] = argv;
  if (command === "migration-names" && rest.length === 0) {
    process.stdout.write(`${(await homeMigrationNames()).join("\n")}\n`);
    return 0;
  }
  if (command === "check-update" && rest.length === 0) {
    // The installer can tell that the candidate ran a migration even after
    // Compose has removed this one-off container.
    let migrating = false;
    const result = await checkDeploymentUpdate(parseHostConfig(environment), () => {
      migrating = true;
    }).catch((error: unknown) => {
      if (migrating) process.stdout.write("migration-failed\n");
      throw error;
    });
    process.stdout.write(`${result}\n`);
    return 0;
  }
  if (command === "restored") {
    const {
      epoch,
      "host-credential-file": file,
      "snapshot-created-at": snapshotCreatedAt,
      "transfer-id": transferId,
      "completion-token-file": tokenFile,
      "from-epoch": fromEpoch,
      "connect-generation": connectGeneration,
    } = parseArgs({
      args: rest,
      options: {
        epoch: { type: "string" },
        "host-credential-file": { type: "string" },
        "snapshot-created-at": { type: "string" },
        "transfer-id": { type: "string" },
        "completion-token-file": { type: "string" },
        "from-epoch": { type: "string" },
        "connect-generation": { type: "string" },
      },
      strict: true,
    }).values;
    if (
      (epoch === undefined) !== (file === undefined) ||
      (snapshotCreatedAt !== undefined &&
        (epoch === undefined ||
          !z.iso.datetime({ offset: true }).safeParse(snapshotCreatedAt).success)) ||
      (transferId === undefined) !== (tokenFile === undefined) ||
      (transferId === undefined) !== (fromEpoch === undefined) ||
      (transferId === undefined) !== (connectGeneration === undefined) ||
      (epoch !== undefined && fromEpoch !== undefined) ||
      !/^[1-9][0-9]{0,8}$/u.test(epoch ?? fromEpoch ?? "1") ||
      !/^[0-9]{1,15}$/u.test(connectGeneration ?? "0")
    ) {
      process.stderr.write(`${usage}\n`);
      return 2;
    }
    const fence =
      file === undefined
        ? undefined
        : {
            epoch: Number(epoch),
            hostCredential: await readSecretFile(file, "Host credential"),
            ...(snapshotCreatedAt && { snapshotCreatedAt: new Date(snapshotCreatedAt) }),
          };
    const reclaim =
      transferId === undefined
        ? undefined
        : {
            transferId,
            completionToken: await readSecretFile(tokenFile!, "completion token"),
            fromEpoch: Number(fromEpoch),
            connectGeneration: Number(connectGeneration),
          };
    await prepareRestoredDeployment(parseHostConfig(environment), fence, reclaim);
    return 0;
  }
  if (command === "receive") {
    const { into, "agent-home": agentHome } = parseArgs({
      args: rest,
      options: { into: { type: "string" }, "agent-home": { type: "string" } },
      strict: true,
    }).values;
    if (!into) {
      process.stderr.write(`${usage}\n`);
      return 2;
    }
    const offer = TransferCopyOfferSchema.parse(JSON.parse(await text(process.stdin)));
    const stop = new AbortController();
    process.once("SIGTERM", () => stop.abort(new Error("Stopped")));
    return agentHome
      ? receiveCopies(into, agentHome, offer, stop.signal)
      : receiveHostCopy(into, offer, stop.signal, (await homeMigrationNames()).at(-1));
  }
  if (command === "prepare") {
    const { into } = parseArgs({
      args: rest,
      options: { into: { type: "string" } },
      strict: true,
    }).values;
    const { databaseUrl, postgresBinDirectory } = parseHostConfig(environment);
    if (!into || !postgresBinDirectory) {
      process.stderr.write(`${usage}\n`);
      return 2;
    }
    await prepareOwnTables({ binDirectory: postgresBinDirectory, databaseUrl }, into);
    return 0;
  }
  if (command === "read-dump") {
    const { from } = parseArgs({
      args: rest,
      options: { from: { type: "string" } },
      strict: true,
    }).values;
    // The one thing it is told, and no secret: where the image has its programs.
    const binDirectory = environment.OPENSTEER_POSTGRES_BIN_DIR;
    if (!from || !binDirectory) {
      process.stderr.write(`${usage}\n`);
      return 2;
    }
    await serveDump(binDirectory, from);
    return 0;
  }
  const { values } = parseArgs({
    args: rest,
    options: {
      output: { type: "string" },
      input: { type: "string" },
      quiesced: { type: "boolean", default: false },
      "promote-runner": { type: "string" },
      "agent-home": { type: "string" },
      "credential-key-out": { type: "string" },
      "transfer-id": { type: "string" },
      "completion-token": { type: "string" },
      "completion-token-file": { type: "string" },
      "from-epoch": { type: "string" },
      arrived: { type: "string" },
      tables: { type: "string" },
      reading: { type: "string" },
      "data-key-file": { type: "string" },
      "unauthenticated-plain-archive": { type: "boolean", default: false },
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
  if (
    !values.input ||
    Boolean(values["data-key-file"]) === values["unauthenticated-plain-archive"]
  ) {
    process.stderr.write(`${usage}\n`);
    return 2;
  }
  if (config.managedHome && !values.reading) {
    process.stderr.write("A Cloud Computer's adopt needs --reading, and its reader beside it.\n");
    return 2;
  }
  const hasTransferId = values["transfer-id"] !== undefined;
  const hasTokenFlag = values["completion-token"] !== undefined;
  const hasTokenFile = values["completion-token-file"] !== undefined;
  if ((hasTokenFlag && hasTokenFile) || hasTransferId !== (hasTokenFlag || hasTokenFile)) {
    process.stderr.write(`${usage}\n`);
    return 2;
  }
  const fromEpoch = values["from-epoch"];
  if (hasTransferId) {
    if (fromEpoch === undefined || !/^[1-9][0-9]{0,8}$/u.test(fromEpoch.trim())) {
      process.stderr.write(`${usage}\n`);
      return 2;
    }
  } else if (fromEpoch !== undefined) {
    process.stderr.write(`${usage}\n`);
    return 2;
  }
  const completion = hasTransferId
    ? {
        transferId: values["transfer-id"]!.trim(),
        completionToken: hasTokenFile
          ? await readSecretFile(values["completion-token-file"]!, "completion token")
          : values["completion-token"]!.trim(),
        fromEpoch: Number(fromEpoch!.trim()),
      }
    : undefined;
  if (completion && (!completion.transferId || !completion.completionToken)) {
    process.stderr.write(`${usage}\n`);
    return 2;
  }
  try {
    const input = values.input === "-" ? process.stdin : createReadStream(values.input);
    const result = await adoptDeployment(
      config,
      values["data-key-file"]
        ? { sealed: input, dataKey: await readDataKey(values["data-key-file"]) }
        : { unauthenticatedPlain: input },
      {
        ...(values["promote-runner"]
          ? { promoteRunnerId: RunnerIdSchema.parse(values["promote-runner"]) }
          : {}),
        ...(values["agent-home"] ? { agentHome: values["agent-home"] } : {}),
        ...(values.arrived ? { arrived: values.arrived } : {}),
        ...(values.tables ? { tables: values.tables } : {}),
        ...(values.reading ? { reading: values.reading } : {}),
        ...(values["credential-key-out"] ? { credentialKeyOut: values["credential-key-out"] } : {}),
        ...(completion ? { completion } : {}),
      },
    );
    process.stderr.write(
      `${JSON.stringify({ archiveId: result.manifest.archiveId, ...result.adoption })}\n`,
    );
    return 0;
  } catch (error) {
    const code = adoptFailureExitCode(error);
    if (code === null) throw error;
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return code;
  }
}

if (startedDirectly(import.meta.url)) {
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
