import { refused, type RunnerId } from "@opensteer/core";
import type { LocalToolFiles } from "@opensteer/integration-core/local-mcp";
import type { RunnerRegistry } from "@opensteer/orchestration";
import type { LocalToolCallFiles } from "@opensteer/protocol";
import { OperationOutcomeUnknown } from "../../agent-work/agent-work-service.js";
import type { ToolCaller } from "../../agents/tool-caller.js";
import type { RunFileRelay } from "../../agents/run-file-relay.js";
import type { ServerToolResult } from "./server-mcp.js";

/** What moving a file between a Run and a local plugin needs from the Host. */
export interface RunFilePort {
  readonly relay: Pick<RunFileRelay, "open">;
  request: RunnerRegistry["requestRunFile"];
  /** Whether this Runner can give a Run files and take them from it. */
  runFiles(runnerId: RunnerId): boolean;
}

/** One call's files on their way between its Run and the computer its plugin is on. */
export interface ToolFileRoute {
  readonly files: LocalToolCallFiles;
  /** The call's answer, once its files have arrived or are known not to. */
  deliver(call: Promise<ServerToolResult>): Promise<ServerToolResult>;
}

const said = (text: string): ServerToolResult => ({
  content: [{ type: "text", text }],
  isError: true,
});

interface ToolFileMove {
  readonly port: RunFilePort | undefined;
  readonly move: LocalToolFiles;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly run: ToolCaller["run"];
}

/** The files a call moves, or undefined when it moves none. Refuses those that can't travel. */
export function movedFiles({ port, move, run, arguments: { files } }: ToolFileMove) {
  const paths = move === "send" && Array.isArray(files) ? files.map(String) : [];
  if (move === "send" && paths.length === 0) return undefined;
  if (!run) throw refused("conflict", "Files move only inside a task. Delegate a task to do this.");
  if (!port?.runFiles(run.runnerId))
    throw refused("conflict", "Files can't move to or from the computer running this task.");
  return { paths, port, run };
}

/**
 * How a call's files travel, or undefined when it moves none. The Run's own Runner keeps them on
 * that computer; only a Run elsewhere sends bytes through the Host.
 */
export function routeToolFiles(
  input: ToolFileMove & {
    /** The computer the plugin is on. */
    readonly runnerId: RunnerId;
    readonly signal: AbortSignal;
  },
): ToolFileRoute | undefined {
  const { move, runnerId, signal } = input;
  const moved = movedFiles(input);
  if (!moved) return undefined;
  const { paths, port, run } = moved;
  const execution = { bindingGeneration: run.bindingGeneration, runId: run.runId };
  if (run.runnerId === runnerId)
    return { files: { move, run: execution }, deliver: async (call) => call };
  const relays = (move === "send" ? paths : [""]).map(() => port.relay.open());
  const close = (failure?: Error) => relays.forEach((relay) => relay.close(failure));
  const stop = new AbortController();
  // The Run's side. A path it refuses ends the wait on the other side at once.
  const peer = port
    .request(
      run.runnerId,
      move === "send"
        ? {
            execution,
            files: paths.map((path, index) => ({ path, transfer: relays[index]!.upload })),
            type: "host.run-file.send",
          }
        : {
            execution,
            transfers: relays.map(({ download }) => download),
            type: "host.run-file.receive",
          },
      AbortSignal.any([signal, stop.signal]),
    )
    .then(
      (result) => {
        if (!result.ok) close(new Error(result.message));
        return result;
      },
      (error: unknown) => {
        close(error instanceof Error ? error : undefined);
        return undefined;
      },
    );
  return {
    files: {
      move,
      transfers: relays.map((relay) => (move === "send" ? relay.download : relay.upload)),
    },
    async deliver(call) {
      try {
        const [settled] = await Promise.allSettled([call]);
        const ok = settled.status === "fulfilled" && !settled.value.isError;
        // A send that may have happened keeps that answer, whatever became of its files.
        if (settled.status === "rejected" && settled.reason instanceof OperationOutcomeUnknown)
          throw settled.reason;
        if (!ok) close();
        const sides = await peer;
        if ((move === "receive" || !ok) && sides?.ok === false && sides.message)
          return said(sides.message);
        if (settled.status === "rejected") throw settled.reason;
        if (!ok || move === "send") return settled.value;
        const path = sides?.paths?.[0];
        if (!path) return said("The file did not reach this task. Try again.");
        const structuredContent = { ...(settled.value.structuredContent as object), path };
        return {
          ...settled.value,
          content: [{ type: "text", text: JSON.stringify(structuredContent) }],
          structuredContent,
        };
      } finally {
        close();
        stop.abort();
      }
    },
  };
}
