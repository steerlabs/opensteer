/* oxlint-disable opensteer/no-real-time-wait-in-tests -- The fixed observation interval is the benchmark workload. */
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir, arch, release, loadavg } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { chromium, type Browser } from "playwright-core";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { delay } from "@opensteer/shared/delay";
import { macHub } from "../apps/host/src/computer-use/mac-display-bench.test-support.js";
import { MacWindowVideoRelay } from "../apps/runner/src/computer-apps/mac-window-video-relay.js";
import type { ViewerSurfaceSnapshot } from "../apps/web/src/media/media-viewer.worker.js";
import {
  MediaRecordType,
  isKeyFrame,
  peekMediaRecord,
  readFrameHeader,
} from "../packages/media/src/index.js";
import { linkProfiles, startShapingProxy } from "./mobile-network/proxy.test-support.js";
import { liveEncoderBinary, offscreenMacHelper } from "./mac-display/live-encoder.test-support.js";
import type { benchmarkMacViewer } from "./mac-display/media-viewer.test-support.js";

function percentile(values: number[], fraction: number) {
  return (
    values.toSorted((a, b) => a - b)[Math.max(0, Math.ceil(values.length * fraction) - 1)] ?? null
  );
}
const scenarioSchema = z.enum(["lan", "4g", "weak-cell", "edge", "handover", "mixed"]);
type Scenario = z.infer<typeof scenarioSchema>;
const deadline = <T>(promise: Promise<T>, message: string | (() => string)) =>
  withTimeout(promise, 15_000, {
    timeoutError: () => new Error(typeof message === "string" ? message : message()),
  });

async function runScenario(
  browser: Browser,
  viewerBundle: string,
  build: Awaited<ReturnType<typeof liveEncoderBinary>>,
  duration: number,
  fps: number,
  scenario: Scenario,
) {
  const cleanup: (() => Promise<unknown> | void)[] = [];
  const failures: unknown[] = [];
  const errors: string[] = [];
  const origin = performance.now();
  const producer = offscreenMacHelper(build.binary, duration, fps, (error) => errors.push(error));
  const { captures, emitted, drops, demands } = producer;
  cleanup.push(producer.close);

  let keyframes = 0;
  let producerAcks = 0;
  let producerCreditStalls = 0;
  const host = await macHub((operation) => {
    switch (operation.type) {
      case "host.integrations.media.start":
      case "host.integrations.media.demand":
      case "host.integrations.media.refresh":
      case "host.integrations.media.stop":
        relay.handle(operation);
        return;
      default:
        throw new Error(`Unexpected benchmark integration operation ${operation.type}`);
    }
  });
  const relay = new MacWindowVideoRelay(producer.helper, host.uplink, async (event) => {
    if (event.type === "runner.integrations.media.stopped") host.stopped(event.streamId);
  });
  cleanup.push(() => relay.close(), host.close);
  cleanup.push(
    host.uplink.onDisconnected(() => errors.push("Benchmark producer uplink disconnected")),
  );
  const send = host.uplink.sendRecord.bind(host.uplink);
  vi.spyOn(host.uplink, "sendRecord").mockImplementation((record) => {
    const connected = host.uplink.connected;
    const sent = send(record);
    if (peekMediaRecord(record).type === MediaRecordType.FRAME) {
      // On an open link, MediaUplink refuses a send when its socket buffer has no room.
      if (!sent && connected) producerCreditStalls++;
      if (sent && isKeyFrame(readFrameHeader(record))) keyframes++;
    }
    return sent;
  });
  const register = host.uplink.registerLocalStream.bind(host.uplink);
  vi.spyOn(host.uplink, "registerLocalStream").mockImplementation((handle, control) =>
    register(handle, (record) => {
      if (peekMediaRecord(record).type === MediaRecordType.ACK) producerAcks++;
      control(record);
    }),
  );
  const results = await (async () => {
    await vi.waitFor(() => expect(host.uplink.connected).toBe(true), { timeout: 15_000 });
    const viewers = [];
    for (const profile of scenario === "mixed"
      ? (["lan", "weak-cell"] as const)
      : [scenario === "handover" ? "weak-cell" : scenario]) {
      const link = linkProfiles[profile];
      const proxy = await startShapingProxy(
        new URL(host.origin),
        scenario === "handover"
          ? { ...link, stall: { everyChunks: 20, delayMs: 2000, once: true } }
          : link,
      );
      cleanup.push(() => deadline(proxy.close(), "Shaping proxy did not close"));
      const page = await browser.newPage();
      cleanup.push(() => deadline(page.close(), "Headless viewer did not close"));
      page.on("pageerror", (error) => errors.push(String(error)));
      if (process.env.OPENSTEER_MAC_BENCH_TRACE)
        page.on("console", (message) => console.log(profile, message.text()));
      await page.context().addCookies([{ name: "benchmark", value: profile, url: proxy.origin }]);
      await page.goto(proxy.origin);

      const paints: { at: number; ageMs: number }[] = [];
      const received: { at: number; key: boolean }[] = [];
      const transitions: {
        atMs: number;
        record: ViewerSurfaceSnapshot | { code: number; reason: string };
      }[] = [];
      const decoderRequests: number[] = [];
      const first = Promise.withResolvers<void>();
      await page.exposeFunction("painted", (sequence: number, time: number) => {
        const capture = captures.get(sequence);
        if (capture === undefined) {
          errors.push(`Missing capture timestamp ${sequence}`);
          return;
        }
        const at = time - performance.timeOrigin;
        paints.push({ at, ageMs: at - capture });
        first.resolve();
      });
      await page.exposeFunction("received", (key: boolean, time: number) => {
        received.push({ at: time - performance.timeOrigin, key });
      });
      await page.exposeFunction("state", (record: ViewerSurfaceSnapshot) => {
        transitions.push({ atMs: performance.now() - origin, record });
        if (record.reason === "decoder-unsupported") errors.push(record.reason);
      });
      await page.exposeFunction("benchmarkSocketClosed", (code: number, reason: string) => {
        transitions.push({ atMs: performance.now() - origin, record: { code, reason } });
      });
      await page.exposeFunction("keyRequested", () => decoderRequests.push(performance.now()));
      await page.addScriptTag({ content: viewerBundle });
      await page.evaluate(
        ({ origin, source }) => {
          const bridge = globalThis as unknown as {
            MacDisplayBenchmark: { benchmarkMacViewer: typeof benchmarkMacViewer };
            painted: Parameters<typeof benchmarkMacViewer>[2]["painted"];
            received: Parameters<typeof benchmarkMacViewer>[2]["received"];
            state: Parameters<typeof benchmarkMacViewer>[2]["state"];
            keyRequested: Parameters<typeof benchmarkMacViewer>[2]["keyRequested"];
            benchmarkSocketClosed: Parameters<typeof benchmarkMacViewer>[2]["closed"];
            closeBenchmark?: () => void;
          };
          bridge.closeBenchmark = bridge.MacDisplayBenchmark.benchmarkMacViewer(
            `${origin.replace("http:", "ws:")}/v1/media`,
            { kind: "display", source },
            {
              painted: bridge.painted,
              received: bridge.received,
              state: bridge.state,
              keyRequested: bridge.keyRequested,
              closed: bridge.benchmarkSocketClosed,
            },
          );
        },
        { origin: proxy.origin, source: host.source },
      );
      cleanup.push(() =>
        page.evaluate(() => {
          (globalThis as { closeBenchmark?: () => void }).closeBenchmark?.();
        }),
      );
      viewers.push({
        profile,
        paints,
        received,
        proxy,
        first: first.promise,
        transitions,
        decoderRequests,
      });
    }
    const traces = viewers.map((viewer) => viewer.transitions);
    await deadline(
      Promise.all(viewers.map((viewer) => viewer.first)),
      () =>
        `No first paint in ${scenario} (${emitted.length} encoded, ${producerAcks} producer ACKs): ${errors.join(", ")} ${JSON.stringify(traces)}`,
    );
    const begin = performance.now();
    const byteStarts = viewers.map((v) =>
      v.proxy.connections.reduce((sum, c) => sum + c.bytesDown + c.bytesUp, 0),
    );
    await delay(duration * 1000);
    const end = performance.now();
    return viewers.map((viewer, viewerIndex) => {
      const paints = viewer.paints.filter((p) => p.at >= begin && p.at < end);
      const gaps = [
        ...paints.map((p, i) => p.at - (paints[i - 1]?.at ?? begin)),
        end - (paints.at(-1)?.at ?? begin),
      ];
      const ages = paints.map((p) => p.ageMs);
      const seconds = (end - begin) / 1000;
      expect(paints.length, `No paints during ${scenario} for ${viewer.profile}`).toBeGreaterThan(
        0,
      );
      expect(
        viewer.transitions.some(
          ({ record }) =>
            "picture" in record &&
            record.picture === "frame" &&
            record.config?.displayWindow === true &&
            record.config.geometryRevision === record.displayedEpoch,
        ),
        `No Mac window CONFIG for a painted generation in ${scenario} for ${viewer.profile}`,
      ).toBe(true);
      const ack = (host.ackSamples.get(`benchmark=${viewer.profile}`) ?? [])
        .filter((s) => s.at >= begin && s.at < end)
        .map((s) => s.delay);
      const capIntervals = demands
        .map((d, i) => ({
          cap: d.maxBitrate,
          seconds:
            Math.max(0, Math.min(end, demands[i + 1]?.at ?? end) - Math.max(begin, d.at)) / 1000,
        }))
        .filter((d) => d.cap !== null && d.seconds > 0);
      const cappedSeconds = capIntervals.reduce((n, d) => n + d.seconds, 0);
      const meanHostCap = cappedSeconds
        ? capIntervals.reduce((n, d) => n + d.cap! * d.seconds, 0) / cappedSeconds
        : null;
      return {
        scenario,
        profile: viewer.profile,
        fps,
        contentHash: build.hash,
        encoderFps: emitted.filter((f) => f.at >= begin && f.at < end).length / seconds,
        encoderDrops: drops.filter((at) => at >= begin && at < end).length,
        emittedBitrate:
          emitted.filter((f) => f.at >= begin && f.at < end).reduce((n, f) => n + f.bytes * 8, 0) /
          seconds,
        bitrateTrace: Array.from({ length: Math.ceil(seconds) }, (_, i) => {
          const at = begin + i * 1000;
          const until = Math.min(end, at + 1000);
          return {
            atMs: at - origin,
            emittedBitrate:
              emitted
                .filter((f) => f.at >= at && f.at < until)
                .reduce((n, f) => n + f.bytes * 8, 0) /
              ((until - at) / 1000),
            hostCap: demands.findLast((d) => d.at <= at)?.maxBitrate ?? null,
          };
        }),
        durationSeconds: seconds,
        observationStartMs: begin - origin,
        meanHostCap,
        cappedSeconds,
        paintCount: paints.length,
        paintedFps: paints.length / seconds,
        deliveredFps: viewer.received.filter((t) => t.at >= begin && t.at < end).length / seconds,
        gapP50Ms: percentile(gaps, 0.5),
        gapP95Ms: percentile(gaps, 0.95),
        gapMaxMs: Math.max(...gaps),
        ageP50Ms: percentile(ages, 0.5),
        ageP95Ms: percentile(ages, 0.95),
        ageP99Ms: percentile(ages, 0.99),
        freezes250: {
          count: gaps.filter((g) => g > 250).length,
          totalMs: gaps.filter((g) => g > 250).reduce((a, b) => a + b, 0),
        },
        freezes1000: {
          count: gaps.filter((g) => g > 1000).length,
          totalMs: gaps.filter((g) => g > 1000).reduce((a, b) => a + b, 0),
        },
        bytesPerSecond:
          (viewer.proxy.connections.reduce((sum, c) => sum + c.bytesDown + c.bytesUp, 0) -
            byteStarts[viewerIndex]!) /
          seconds,
        ackP50Ms: percentile(ack, 0.5),
        ackP95Ms: percentile(ack, 0.95),
        keyframesSent: keyframes,
        refreshRequests: producer.refreshes(),
        producerAcks,
        producerCreditStalls,
        viewerKeyframes: viewer.received.filter((f) => f.at >= begin && f.at < end && f.key).length,
        viewerCreditStalls: host.viewerStalls.get(`benchmark=${viewer.profile}`) ?? 0,
        recoveryTrace: viewer.transitions,
        decoderKeyRequests: viewer.decoderRequests.filter((at) => at >= begin && at < end).length,
        demandTrace: demands.map(({ at, ...demand }) => ({ atMs: at - origin, ...demand })),
        errors,
      };
    });
  })().catch((error: unknown) => {
    failures.push(error);
    return [];
  });
  for (const close of cleanup.reverse()) {
    try {
      await close();
    } catch (error) {
      failures.push(error);
    }
  }
  vi.restoreAllMocks();
  if (errors.length) failures.push(new Error(`Benchmark viewer errors: ${errors.join(", ")}`));
  if (failures.length) throw new AggregateError(failures, "Mac benchmark or cleanup failed");
  return results;
}

it("benchmarks synthetic Mac video through the real Host and shared WebCodecs viewer", async () => {
  if (process.platform !== "darwin") throw new Error("Requires macOS VideoToolbox");
  const directory =
    process.env.OPENSTEER_MAC_BENCH_OUT ??
    (await mkdtemp(join(tmpdir(), "opensteer-mac-display-")));
  await mkdir(directory, { recursive: true });
  const duration = Number(process.env.OPENSTEER_MAC_BENCH_DURATION ?? 20);
  if (!Number.isSafeInteger(duration) || duration < 4 || duration > 120)
    throw new Error("Duration must be 4..120 seconds");
  const fpsValues = (process.env.OPENSTEER_MAC_BENCH_FPS ?? "30,60")
    .split(",")
    .map((v) => z.union([z.literal(30), z.literal(60)]).parse(Number(v)));
  const scenarios = (
    process.env.OPENSTEER_MAC_BENCH_SCENARIO ?? "lan,4g,weak-cell,edge,handover,mixed"
  )
    .split(",")
    .map((s) => scenarioSchema.parse(s));
  const bundle = await build({
    entryPoints: [join(import.meta.dirname, "mac-display/media-viewer.test-support.ts")],
    bundle: true,
    write: false,
    format: "iife",
    globalName: "MacDisplayBenchmark",
    platform: "browser",
  });
  const encoderBuild = await liveEncoderBinary(directory);
  await writeFile(
    join(directory, "environment.json"),
    JSON.stringify(
      {
        revision: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
        recordedAt: new Date().toISOString(),
        node: process.version,
        architecture: arch(),
        macOS: release(),
        loadAverage: loadavg(),
        fpsValues,
        scenarios,
        duration,
        note: "Live production VideoToolbox encoder with offscreen deterministic content. Paint means the shared WebCodecs viewer drew to its canvas.",
      },
      null,
      2,
    ),
  );
  process.stdout.write(`Mac display benchmark at ${directory}\n`);
  const browser = await chromium.launch({ headless: true });
  const results = [];
  try {
    for (const fps of fpsValues) {
      for (const scenario of scenarios) {
        const batch = await runScenario(
          browser,
          bundle.outputFiles[0]!.text,
          encoderBuild,
          duration,
          fps,
          scenario,
        );
        results.push(...batch);
        await writeFile(join(directory, "results.json"), JSON.stringify(results, null, 2));
        process.stdout.write(
          "scenario viewer input paints painted delivered gap95 age50 age95 age99 freezes bitrate capMean encoderFps drops refresh\n",
        );
        for (const r of batch) {
          process.stdout.write(
            `${r.scenario} ${r.profile} ${r.fps} ${r.paintCount} ${r.paintedFps.toFixed(1)} ${r.deliveredFps.toFixed(1)} ${r.gapP95Ms?.toFixed(0)} ${r.ageP50Ms?.toFixed(0)} ${r.ageP95Ms?.toFixed(0)} ${r.ageP99Ms?.toFixed(0)} ${r.freezes1000.count} ${Math.round(r.emittedBitrate)} ${r.meanHostCap === null ? "uncapped" : Math.round(r.meanHostCap)} ${r.encoderFps.toFixed(1)} ${r.encoderDrops} ${r.refreshRequests}\n`,
          );
        }
      }
    }
  } finally {
    await deadline(browser.close(), "Headless Chromium did not close");
  }
});
