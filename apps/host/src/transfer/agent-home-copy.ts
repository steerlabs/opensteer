import { Readable } from "node:stream";
import { OpensteerError, type DeploymentId, type RunnerId } from "@opensteer/core";
import { CopyLostError, type CopyPosition, type CopyProgress } from "@opensteer/deployment-archive";
import {
  homeFilesMaxBytes,
  type HostHomeFileRequest,
  type RunFileTransferBinding,
  type RunnerConnectionFence,
  type RunnerHomeFileData,
  type RunnerHomeFileResult,
} from "@opensteer/protocol";
import type { RunFileRelay } from "../agents/run-file-relay.js";
import type { CopySource } from "../main-computer/move-copies.js";

type CopyAsk = Omit<
  Extract<HostHomeFileRequest, { readonly type: "host.home-files.copy" }>,
  keyof RunnerConnectionFence | "requestId"
>;
type BindTransfer = (binding: RunFileTransferBinding, signal: AbortSignal) => void;
type CopyAnswer = Extract<RunnerHomeFileData, { readonly kind: "copy" }>;

/** How long an answer waits for the computer to wake; it is asked again until it is there. */
const wakeWithinMs = 15_000;

/**
 * A move's copy of an Agent home that is on another computer than this Home: that computer makes the
 * parts, and they pass through here to whoever asks, without touching this disk.
 */
export function agentHomeCopy(input: {
  readonly archiveId: string;
  readonly deploymentId: DeploymentId;
  /** Base64: seals this copy alone. */
  readonly dataKey: string;
  readonly relay: Pick<RunFileRelay, "open" | "bind" | "download">;
  readonly request: (
    computer: RunnerId,
    request: CopyAsk,
    signal: AbortSignal,
    bind?: BindTransfer,
  ) => Promise<RunnerHomeFileResult>;
  readonly computer: () => Promise<RunnerId>;
  /** Wakes that computer if it sleeps, and waits until its Agent home is there. */
  readonly awake: (computer: RunnerId, signal: AbortSignal) => Promise<void>;
}): CopySource {
  const { archiveId, dataKey, deploymentId, relay } = input;
  const closed = new AbortController();
  let progress: CopyProgress = {
    caughtUp: false,
    completed: null,
    looks: 0,
    sentBytes: 0,
    totalBytes: null,
  };
  let waking: Promise<void> | undefined;

  const ask = async (
    computer: RunnerId,
    position: CopyPosition,
    seal: string | null,
    signal: AbortSignal,
    send?: CopyAsk["send"],
    bind?: BindTransfer,
  ): Promise<CopyAnswer["next"]> => {
    const answer = await input.request(
      computer,
      {
        type: "host.home-files.copy",
        archiveId,
        deploymentId,
        dataKey,
        position,
        seal,
        ...(send ? { send } : {}),
      },
      signal,
      bind,
    );
    if (!answer.ok || answer.data?.kind !== "copy")
      throw new OpensteerError({
        code: "folder_unavailable",
        message: answer.message ?? "The computer with Agent home couldn’t copy it",
      });
    progress = answer.data.progress;
    return answer.data.next;
  };

  return {
    get progress() {
      return progress;
    },
    async close() {
      closed.abort(new Error("This move's copy ended."));
    },
    async next(position, { seal }) {
      const computer = await input.computer();
      waking ??= input.awake(computer, closed.signal).finally(() => {
        waking = undefined;
      });
      const late = AbortSignal.timeout(wakeWithinMs);
      const awake = await Promise.race([
        waking.then(() => true),
        new Promise<false>((resolve) => {
          late.addEventListener("abort", () => resolve(false), { once: true });
        }),
      ]);
      if (!awake) return "making";
      const next = await ask(computer, position, seal, closed.signal);
      if (next === "lost") throw new CopyLostError();
      if (next === "making") return next;
      if (typeof next === "string") return { kind: next };
      return {
        kind: "part",
        ...next,
        async read(start, wanted) {
          const signal = AbortSignal.any([closed.signal, wanted]);
          /** One transfer; it ends with `signal`, or when the computer refuses or leaves. */
          const transfer = async (from: number) => {
            signal.throwIfAborted();
            const length = Math.min(homeFilesMaxBytes, next.sizeBytes - from);
            const file = relay.open(length);
            const left = () => file.close(new Error("Nobody wants this part any more"));
            signal.addEventListener("abort", left, { once: true });
            void ask(
              computer,
              position,
              seal,
              signal,
              { digest: next.digest, start: from, length, transfer: file.upload },
              (binding, connection) => relay.bind(file.upload, "PUT", binding, connection),
            )
              .then(() => file.close(), file.close)
              .finally(() => signal.removeEventListener("abort", left));
            const { stream, settled } = await relay.download(
              file.download.id,
              file.download.token,
              signal,
            );
            return { end: from + length, stream, settled };
          };
          // The first one before anything is answered: a refusal can still be said.
          let current = await transfer(start);
          return Readable.from(
            (async function* () {
              for (;;) {
                yield* current.stream as AsyncIterable<Buffer>;
                current.settled();
                if (current.end >= next.sizeBytes) return;
                current = await transfer(current.end);
              }
            })(),
            { objectMode: false },
          );
        },
      };
    },
  };
}
