import { constants } from "node:fs";
import { open, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { CopyLostError, ServedCopy } from "@opensteer/deployment-archive";
import type { HostHomeFileRequest, RunnerHomeFileData } from "@opensteer/protocol";
import { ensurePrivateDirectory, noFollowFlag } from "@opensteer/shared/privateFiles";
import { AgentHomeHandoverError, type AgentHomePackUpload } from "./agent-home-handover.js";

export type AgentHomeCopyRequest = Extract<
  HostHomeFileRequest,
  { readonly type: "host.home-files.copy" }
>;

/** An answer has to reach the Host, and whoever asked it, before either gives up. */
const answerWithinMs = 15_000;

/**
 * Agent home's copy ahead of a move away from here, made while everybody works in it
 * (`host.home-files.copy`). One move at a time, kept in this Runner's own folder: another start, or
 * another connection, goes on where this one stopped.
 */
export class AgentHomeCopy {
  readonly #root: string;
  #closing: Promise<void> = Promise.resolve();
  #current: { readonly archiveId: string; readonly copy: Promise<ServedCopy> } | undefined;

  constructor(dataDirectory: string) {
    this.#root = join(dataDirectory, "agent-home-copy");
  }

  async answer(
    agentHome: string,
    request: AgentHomeCopyRequest,
    transfers: AgentHomePackUpload,
    signal: AbortSignal,
  ): Promise<Extract<RunnerHomeFileData, { readonly kind: "copy" }>> {
    const copy = await this.#copy(agentHome, request);
    signal.throwIfAborted();
    const answered = (next: Extract<RunnerHomeFileData, { kind: "copy" }>["next"]) => {
      // A Home of an earlier release refuses an answer with anything more in it.
      const { heldBytes: _held, ...progress } = copy.progress;
      return { kind: "copy", next, progress } as const;
    };
    const next = await copy.next(request.position, request).catch((error: unknown) => {
      if (error instanceof CopyLostError) return "lost" as const;
      throw error;
    });
    if (typeof next === "string") return answered(next);
    if (next.kind !== "part") return answered(next.kind);
    const { digest, file, final, sizeBytes } = next;
    const { send } = request;
    if (send) {
      const end = send.start + send.length;
      if (send.digest !== digest || end > sizeBytes)
        throw new AgentHomeHandoverError("conflict", "That part of the copy is made again");
      const handle = await open(file, constants.O_RDONLY | noFollowFlag());
      try {
        await transfers.upload(
          send.transfer,
          {
            body: handle.createReadStream({ start: send.start, end: end - 1, autoClose: false }),
            size: send.length,
            name: "agent-home-part",
          },
          signal,
          request,
        );
      } finally {
        await handle.close();
      }
    }
    return answered({ digest, final, sizeBytes });
  }

  /** Ends what is being read; what the target has stays written down. */
  close(): Promise<void> {
    const current = this.#current;
    if (current) {
      this.#current = undefined;
      // A part may still be writing after its answer timed out. Every close and open waits for it.
      this.#closing = current.copy.then(
        (copy) => copy.close(),
        () => undefined,
      );
    }
    return this.#closing;
  }

  // Register answer's next() on the opening itself, ahead of a close requested in the same turn.
  #copy(agentHome: string, request: AgentHomeCopyRequest): Promise<ServedCopy> {
    const { archiveId, dataKey, deploymentId } = request;
    if (this.#current?.archiveId === archiveId) return this.#current.copy;
    const ending = this.close();
    const opening = (async () => {
      await ending;
      await ensurePrivateDirectory(this.#root);
      // What an earlier move that ended left is of no use to this one.
      for (const name of await readdir(this.#root))
        if (name !== archiveId) await rm(join(this.#root, name), { recursive: true, force: true });
      return ServedCopy.open({
        archiveId,
        deploymentId,
        name: "agent-home",
        dataKey: Buffer.from(dataKey, "base64"),
        trees: [{ root: "agent-home", directory: agentHome, withoutInstalled: true }],
        stateDirectory: join(this.#root, archiveId),
        answerWithinMs,
      });
    })();
    this.#current = { archiveId, copy: opening };
    opening.catch(() => {
      if (this.#current?.copy === opening) this.#current = undefined;
    });
    return opening;
  }
}
