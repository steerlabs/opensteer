import { mkdir, realpath, rm } from "node:fs/promises";
import { text } from "node:stream/consumers";
import { TransferCopyOfferSchema } from "@opensteer/control-plane-protocol/main-computer-completion";
import {
  CopyEndedError,
  CopyNoRoomError,
  TreeCopyReceiver,
  receiveCopy,
} from "@opensteer/deployment-archive";
import { startedDirectly } from "@opensteer/shared/processControl";
import { agentHomeArrival, clearArrivals } from "./folders/agent-home-handover.js";

const usage = `Usage: receive-agent-home <Agent home>, with the offer of a move's copies as JSON on stdin.

Brings Agent home to this computer while the person still works on the old one, into a folder of its
own beside the Agent home here. The Runner puts it in place once Opensteer moved here. Run again, it
goes on where it stopped.
Exit 0: everything of the sealed source is here. 1: something failed, run it again. 2: usage.
Exit 5: the source no longer offers it; what arrived is gone. 6: the disk is full.`;

/** Exit status as `usage` says it. */
export async function receiveAgentHomeMain(
  argv: readonly string[],
  input: AsyncIterable<Uint8Array | string>,
  signal?: AbortSignal,
): Promise<number> {
  const [folder, ...rest] = argv;
  if (!folder || rest.length > 0) {
    process.stderr.write(`${usage}\n`);
    return 2;
  }
  const offer = TransferCopyOfferSchema.parse(JSON.parse(await text(input as never)));
  const copy = offer.copies.find(({ name }) => name === "agent-home");
  if (!copy) throw new Error("This offer has no Agent home");
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const agentHome = await realpath(folder);
  const arrival = agentHomeArrival(agentHome, offer.archiveId);
  // What an earlier move that ended brought is of no use to this one.
  await clearArrivals(agentHome, arrival.folder);
  await mkdir(arrival.folder, { recursive: true, mode: 0o700 });
  try {
    await receiveCopy({
      url: copy.url,
      downloadToken: copy.downloadToken,
      receiver: await TreeCopyReceiver.open({
        archiveId: offer.archiveId,
        deploymentId: offer.deploymentId,
        name: "agent-home",
        dataKey: Buffer.from(copy.dataKey, "base64"),
        directories: arrival.directories,
        stateDirectory: arrival.stateDirectory,
      }),
      ...(signal ? { signal } : {}),
    });
    return 0;
  } catch (error) {
    if (error instanceof CopyNoRoomError) return 6;
    if (!(error instanceof CopyEndedError)) throw error;
    await rm(arrival.folder, { recursive: true, force: true });
    return 5;
  }
}

if (startedDirectly(import.meta.url)) {
  const stop = new AbortController();
  process.once("SIGTERM", () => stop.abort(new Error("Stopped")));
  receiveAgentHomeMain(process.argv.slice(2), process.stdin, stop.signal).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
