import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { access, mkdir, readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import type { MacVideoHelper } from "../../apps/runner/src/computer-apps/mac-window-video-relay.js";
import {
  DisplayAckSchema,
  encodeDisplayMediaFrame,
  macWindowVideoParams,
  macWindowVideoResults,
  type DisplayStreamId,
} from "../../packages/protocol/src/index.js";

const headerSchema = z.union([
  z.object({ clock: z.number() }),
  z.object({ drop: z.literal(true) }),
  z.object({
    key: z.boolean(),
    codec: z.string(),
    captureUs: z.number(),
    ptsUs: z.number(),
    generation: z.number().int().positive(),
    width: z.number(),
    height: z.number(),
  }),
]);
type EncoderRecord = z.infer<typeof headerSchema>;
export async function liveEncoderBinary(directory: string) {
  const native = join(
    import.meta.dirname,
    "../../apps/desktop/native/computer-use/Sources/ComputerUseCore/Observe",
  );
  const sources = [
    join(import.meta.dirname, "live-encoder.swift"),
    join(native, "MacVideoRate.swift"),
    join(native, "MacVideoEncoder.swift"),
  ];
  const hash = createHash("sha256");
  for (const source of sources) hash.update(await readFile(source));
  const digest = hash.digest("hex");
  const cache = join(directory, "encoder", digest);
  await mkdir(cache, { recursive: true });
  const binary = join(cache, "live-encoder");
  try {
    await access(binary);
  } catch {
    await promisify(execFile)("swiftc", ["-O", ...sources, "-o", `${binary}.partial`], {
      timeout: 120_000,
    });
    await rename(`${binary}.partial`, binary);
  }
  return { binary, hash: digest };
}
function liveEncoder(
  binary: string,
  duration: number,
  record: (header: EncoderRecord, payload: Buffer) => void,
  error: (message: string) => void,
) {
  const child = spawn(binary, [String(duration)], { stdio: ["pipe", "pipe", "pipe"] });
  let stopped = false;
  let buffer = Buffer.alloc(0);
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  child.on("error", (e) => error(String(e)));
  child.stdin.on("error", (e) => {
    if (!stopped) error(String(e));
  });
  let exitError: Error | undefined;
  const closed = new Promise<void>((resolve) =>
    child.once("close", (code, signal) => {
      if (code !== 0) {
        exitError = new Error(`Encoder exited ${code ?? signal}: ${stderr}`);
        error(exitError.message);
      }
      resolve();
    }),
  );
  child.stdout.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4) {
      const length = buffer.readUInt32BE(0);
      if (length > 16 * 1024 * 1024) {
        error("Invalid encoder record length");
        child.kill();
        return;
      }
      if (buffer.length < length + 4) return;
      const body = buffer.subarray(4, length + 4);
      buffer = buffer.subarray(length + 4);
      const end = body.indexOf(10);
      try {
        record(
          headerSchema.parse(JSON.parse(body.subarray(0, end).toString())),
          body.subarray(end + 1),
        );
      } catch (e) {
        error(String(e));
      }
    }
  });
  const command = (value: object) => {
    if (stopped) return;
    child.stdin.write(`${JSON.stringify(value)}\n`);
    if ("stop" in value) {
      stopped = true;
      child.stdin.end();
    }
  };
  return {
    command,
    close: async () => {
      command({ stop: true });
      const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
      try {
        await closed;
        if (exitError) throw exitError;
        if (buffer.length) throw new Error("Truncated encoder record");
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/** Presents the offscreen encoder at the Runner relay's native helper boundary. */
export function offscreenMacHelper(
  binary: string,
  duration: number,
  fps: number,
  error: (message: string) => void,
) {
  const captures = new Map<number, number>();
  const emitted: { at: number; bytes: number }[] = [];
  const drops: number[] = [];
  const demands: { at: number; maxBitrate: number | null; maxLongSide: number }[] = [];
  let refreshes = 0;
  let sequence = 1;
  let generation = 0;
  let encoder: ReturnType<typeof liveEncoder> | undefined;
  let listener: Parameters<MacVideoHelper["onVideoEvent"]>[0] | undefined;
  const attachmentToken = randomUUID();
  const sentAt = new Map<number, number>();
  class EncoderAttachment extends EventEmitter {
    readyState = 1;
    send(raw: string) {
      const { sequence } = DisplayAckSchema.parse(JSON.parse(raw));
      const sent = sentAt.get(sequence);
      if (sent === undefined) return;
      sentAt.delete(sequence);
      encoder?.command({ ack: { delayMs: performance.now() - sent } });
    }

    terminate() {
      this.readyState = 3;
      this.removeAllListeners();
    }
  }
  let attachment: EncoderAttachment | undefined;

  const accept = (streamId: DisplayStreamId) => {
    // Keep generations increasing even when the Host starts a fresh encoder subprocess.
    const generationBase = generation;
    let origin = performance.now();
    return (frame: EncoderRecord, payload: Buffer) => {
      const now = performance.now();
      if ("clock" in frame) {
        origin = now - frame.clock / 1000;
        return;
      }
      if ("drop" in frame) {
        drops.push(now);
        return;
      }
      if (attachment?.readyState !== 1) return;
      const seq = sequence++;
      const epoch = generationBase + frame.generation;
      const { key, codec, width, height } = frame;
      emitted.push({ at: now, bytes: payload.length });
      captures.set(seq, origin + frame.captureUs / 1000);
      sentAt.set(seq, now);
      if (epoch > generation) {
        generation = epoch;
        listener?.({
          kind: "event",
          event: "display.state",
          params: { streamId, state: "live", generation, width, height },
        });
      }
      attachment.emit(
        "message",
        Buffer.from(
          encodeDisplayMediaFrame(
            {
              streamId,
              generation: epoch,
              sequence: seq,
              ptsUs: Math.round(frame.ptsUs),
              key,
              ...(key ? { codec } : {}),
              width,
              height,
            },
            payload,
          ),
        ),
        true,
      );
    };
  };
  const demand = (maxLongSide: number, maxBitrate: number | null) => {
    demands.push({ at: performance.now(), maxBitrate, maxLongSide });
  };
  async function videoRequest(method: keyof typeof macWindowVideoParams, params: unknown) {
    let result = {};
    switch (method) {
      case "display.start": {
        const { streamId, maxLongSide, maxBitrate } = macWindowVideoParams[method].parse(params);
        encoder = liveEncoder(binary, duration, accept(streamId), error);
        demand(maxLongSide, maxBitrate ?? null);
        encoder.command({ start: { maxFps: fps, maxLongSide, maxBitrate: maxBitrate ?? null } });
        result = { attachmentToken };
        break;
      }
      case "display.demand": {
        const { maxBitrate, maxLongSide } = macWindowVideoParams[method].parse(params);
        const previous = demands.at(-1)!;
        if (maxLongSide !== undefined) encoder?.command({ resize: maxLongSide });
        if (maxBitrate !== undefined) encoder?.command({ cap: maxBitrate });
        const cap = maxBitrate === undefined ? previous.maxBitrate : maxBitrate;
        const side = maxLongSide ?? previous.maxLongSide;
        if (cap !== previous.maxBitrate || side !== previous.maxLongSide) demand(side, cap);
        break;
      }
      case "display.refresh":
        refreshes++;
        encoder?.command({ refresh: true });
        break;
      case "display.stop":
        await encoder?.close();
        encoder = undefined;
        sentAt.clear();
        break;
      default:
        throw new Error(`Unexpected benchmark helper method ${method}`);
    }
    return macWindowVideoResults[method].parse(result);
  }
  const helper: MacVideoHelper = {
    videoRequest: videoRequest as MacVideoHelper["videoRequest"],
    openVideoAttachment: () => {
      attachment = new EncoderAttachment();
      return attachment as unknown as ReturnType<MacVideoHelper["openVideoAttachment"]>;
    },
    onVideoEvent(callback) {
      listener = callback;
      return () => {
        listener = undefined;
      };
    },
    onReadinessChanged: () => () => undefined,
    onGrantsChanged: () => () => undefined,
    revalidateReadiness: async () => undefined,
  };
  return {
    helper,
    captures,
    emitted,
    drops,
    demands,
    refreshes: () => refreshes,
    close: () => encoder?.close(),
  };
}
