import { text } from "node:stream/consumers";
import { TransferCopyOfferSchema } from "@opensteer/control-plane-protocol/main-computer-completion";
import { arriveAgentHome } from "@opensteer/deployment-archive";
import { startedDirectly } from "@opensteer/shared/processControl";

const usage = `Usage: receive-agent-home <Agent home>, with the offer of a move's copies as JSON on stdin.

Brings Agent home to this computer while the person still works on the old one, into a folder of its
own beside the Agent home here. The Runner puts it in place once Opensteer moved here. Run again, it
goes on where it stopped.
Exit 0: everything of the sealed source is here. 1: something failed, run it again. 2: usage.
Exit 5: the source no longer offers it; what arrived is gone. 6: the disk is full.
Exit 7: there is no place for it now, as when the disk Agent home is on is not connected.`;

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
  return arriveAgentHome(folder, { ...offer, ...copy }, signal);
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
