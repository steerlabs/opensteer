import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createId, voiceModelSelection } from "@opensteer/core";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { personalWebBuildId } from "@opensteer/protocol";
import { HarnessRegistry } from "@opensteer/harness";
import { CodexHarnessDriver } from "@opensteer/harness-codex";
import { parseAgentExecutionConfig } from "@opensteer/runner";
import { hostCommandPlatform, resolveCommand } from "@opensteer/shared/command";
import { chromium, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { writeWebDistributionManifest } from "../../../../scripts/write-web-distribution-manifest.mjs";
import { startPersonalRuntime } from "../runtime/personal-startup.test-support.js";
import {
  createPersonalVerticalStack,
  readVerticalRunTools,
} from "./vertical-stack.test-support.js";

type TestWindow = {
  peer?: { connectionState: string };
  mic?: { enabled: boolean; readyState: string };
  said: string[];
  held: number;
  audible: boolean;
  heard: string[];
  handoffs: number;
};
const run = promisify(execFile);
const databaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
const home = process.env.CODEX_HOME ?? join(homedir(), ".codex");
const qualify = databaseUrl && process.platform === "darwin" && existsSync(join(home, "auth.json"));
const installed = resolveCommand("codex", {
  cwd: process.cwd(),
  environment: process.env,
  platform: hostCommandPlatform(),
})?.path;
const version = "0.0.0-voice-qualification";

// Substitute only the mic. The app owns the peer, speech playback, navigation and connection.
async function installMicrophone(page: Page) {
  await page.addInitScript(`(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      const ctx = new AudioContext();
      const out = ctx.createMediaStreamDestination();
      const zero = ctx.createConstantSource();
      zero.offset.value = 0;
      zero.connect(out);
      zero.start();
      window.monitor = (stream) => {
        const meter = ctx.createAnalyser();
        ctx.createMediaStreamSource(stream).connect(meter);
        const frame = new Float32Array(meter.fftSize);
        const timer = setInterval(() => {
          meter.getFloatTimeDomainData(frame);
          if (frame.some((sample) => Math.abs(sample) > 0.01)) {
            window.audible = true;
            clearInterval(timer);
          }
          if (window.peer.connectionState === "closed") clearInterval(timer);
        }, 50);
      };
      window.mic = out.stream.getAudioTracks()[0];
      window.speak = async (wav) => {
        const bytes = Uint8Array.from(atob(wav), c => c.charCodeAt(0));
        const source = ctx.createBufferSource();
        source.buffer = await ctx.decodeAudioData(bytes.buffer);
        source.connect(out);
        source.start();
      };
      return out.stream;
    };
    window.heard = [];
    window.said = [];
    window.held = 0;
    window.audible = false;
    window.handoffs = 0;
    const channel = RTCPeerConnection.prototype.createDataChannel;
    RTCPeerConnection.prototype.createDataChannel = function(...args) {
      window.peer = this;
      this.addEventListener("track", (event) => window.monitor(event.streams[0]));
      const dc = channel.apply(this, args);
      dc.addEventListener("message", ({data}) => {
        const event = JSON.parse(data);
        if (event.type === "delegation.created") window.handoffs++;
        if (event.type !== "turn.done") return;
        if (event.turn.role === "user") window.heard.push(event.turn.transcript);
        if (event.turn.role === "assistant") {
          const audio = document.querySelector("audio");
          if (audio?.srcObject?.getAudioTracks()[0]?.enabled && !audio.paused) {
            window.said.push(event.turn.transcript);
          } else window.held++;
        }
      });
      return dc;
    };
  })()`);
}

async function speak(page: Page, wav: string, text: string) {
  await run("say", ["-o", wav, "--data-format=LEI16@24000", text], { timeout: 15_000 });
  await page.evaluate(`window.speak(${JSON.stringify((await readFile(wav)).toString("base64"))})`);
}

describe.skipIf(!qualify)("the Voice button in the shipped web app", () => {
  let scratch: string;
  beforeAll(async () => {
    scratch = await mkdtemp(join(tmpdir(), "opensteer-voice-web-"));
    const directory = join(scratch, "web");
    await run(
      "pnpm",
      ["--filter", "@opensteer/web", "exec", "vite", "build", "--outDir", directory],
      { timeout: 180_000, maxBuffer: 8_000_000 },
    );
    await writeWebDistributionManifest({
      buildId: personalWebBuildId,
      directory,
      hostVersion: version,
    });
  }, 240_000);
  afterAll(async () => {
    if (scratch) await rm(scratch, { force: true, recursive: true });
  });

  it.each(installed ? ["installed", "shipped"] : ["shipped"])(
    "opens the second visible task by voice with %s Codex",
    async (engine) => {
      const executable =
        engine === "installed"
          ? installed
          : parseAgentExecutionConfig(process.env).harnessExecutables.codex;
      if (!executable) throw new Error("Codex executable unavailable");
      const harnesses = new HarnessRegistry();
      harnesses.registerDriver(new CodexHarnessDriver({ launch: { executable, arguments: [] } }));
      const db = await cloneTestDatabase("host", { serverUrl: databaseUrl! });
      onTestFinished(() => db.drop());
      const directory = join(scratch, "web");
      const personal = await startPersonalRuntime({
        databaseUrl: db.url,
        agentHome: { computerId: createId("runner"), path: join(scratch, engine) },
        webDistribution: {
          directory,
          expectedHostVersion: version,
          manifestPath: join(directory, "opensteer-web.json"),
        },
        vertical: {
          databaseUrl: db.url,
          catalogTimeoutMs: 120_000,
          runTimeoutMs: 120_000,
          harnessInstance: {
            config: {},
            driverKind: "codex",
            sourceId: "openai",
            stateKind: "ambient",
          },
          harnesses,
        },
      });
      onTestFinished(() => personal.close());
      const app = createPersonalVerticalStack(personal.agentHome, personal);
      const modelSelection = voiceModelSelection(personal.initialCatalog);
      if (!modelSelection) throw new Error("No model available for voice qualification");
      const titles = new Map<string, string>();
      for (const title of ["Orange River", "Silver Meadow"])
        titles.set(await app.createThread({ modelSelection, title }), title);
      const browser = await chromium.launch({ headless: true });
      onTestFinished(() => browser.close());
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await page.context().addCookies(
        personal.sessionCookie.split(";").map((pair) => {
          const split = pair.indexOf("=");
          return {
            url: personal.hostOrigin.origin,
            name: pair.slice(0, split).trim(),
            value: pair.slice(split + 1),
          };
        }),
      );
      await installMicrophone(page);
      const database = personal.host.store.database;
      try {
        await page.goto(personal.hostOrigin.href);
        const rows = page.locator("#app-sidebar [data-thread-id]:visible");
        await rows.nth(1).waitFor({ timeout: 20_000 });
        const second = await rows.nth(1).getAttribute("data-thread-id");
        const title = second && titles.get(second);
        if (!title) throw new Error("Expected two task rows");
        const draft = "Unsent draft";
        const field = page.locator("[data-composer-input]:visible").first();
        await field.fill(draft);
        await page.getByRole("button", { name: "Talk to Opensteer", exact: true }).first().click();
        await page.waitForFunction(
          () => {
            const w = globalThis as unknown as TestWindow;
            return (
              (w.peer?.connectionState === "connected" && w.mic?.enabled) ||
              w.peer?.connectionState === "closed"
            );
          },
          null,
          { timeout: 65_000 },
        );
        expect(await page.evaluate("window.peer.connectionState")).toBe("connected");
        await page.getByRole("button", { name: "End voice" }).first().waitFor({ timeout: 10_000 });
        expect(page.url()).toBe(personal.hostOrigin.href);
        const wav = join(scratch, "question.wav");
        await speak(
          page,
          wav,
          "Please open the second visible task in my sidebar and tell me its exact title.",
        );
        await page.waitForURL(`**/tasks/${second}*`, { timeout: 75_000 });
        await page.waitForFunction(
          (wanted) =>
            (globalThis as unknown as TestWindow).said.join(" ").toLowerCase().includes(wanted),
          title.toLowerCase(),
          { timeout: 45_000 },
        );
        expect(await page.evaluate("window.heard.length")).toBe(1);
        expect(await page.evaluate("window.handoffs")).toBeGreaterThan(0);
        await page.waitForFunction(() => (globalThis as unknown as TestWindow).audible, null, {
          timeout: 5_000,
        });
        const playback = await page.evaluate(() => {
          const audio = document.querySelector("audio");
          const stream = audio?.srcObject;
          return {
            enabled: stream instanceof MediaStream && stream.getAudioTracks()[0]?.enabled,
            playing: !!audio && !audio.paused && audio.currentTime > 0,
          };
        });
        expect(playback).toEqual({ enabled: true, playing: true });
        // A second spoken turn exercises local navigation with the current view revision.
        await speak(
          page,
          join(scratch, "follow-up.wav"),
          "Now go back to my home screen in Opensteer.",
        );
        await page.waitForURL(personal.hostOrigin.href, { timeout: 75_000 });
        await page.waitForFunction(
          () => (globalThis as unknown as TestWindow).heard.length === 2,
          null,
          { timeout: 15_000 },
        );
        expect(await page.evaluate("window.handoffs")).toBeGreaterThanOrEqual(2);
        await field.waitFor();
        expect(await field.evaluate((el) => ("value" in el ? el.value : el.textContent))).toBe(
          draft,
        );
        await page.getByRole("button", { name: "End", exact: true }).click();
        await page.waitForFunction(() => {
          const w = globalThis as unknown as TestWindow;
          return w.peer?.connectionState === "closed" && w.mic?.readyState === "ended";
        });
        const calls = await database
          .selectFrom("runs")
          .select("id")
          .where("voiceSessionId", "is not", null)
          .execute();
        expect(calls).toHaveLength(1);
        const tools = await readVerticalRunTools(database, calls[0]!.id);
        expect(tools.some(({ tool }) => tool?.name === "opensteer_state")).toBe(true);
        expect(
          tools.filter(({ tool, isError }) => tool?.name === "show_to_person" && !isError),
        ).toHaveLength(2);
        expect(await rows.count()).toBe(2);
      } catch (error) {
        // Only test speech and tool names. Never log session descriptions or page contents.
        const observed = await page.evaluate(() => {
          const w = globalThis as unknown as TestWindow;
          return {
            path: location.pathname,
            heard: w.heard,
            said: w.said,
            held: w.held,
            audible: w.audible,
            handoffs: w.handoffs,
            peer: w.peer?.connectionState,
          };
        });
        const call = await database
          .selectFrom("runs")
          .select(["id", "status"])
          .where("voiceSessionId", "is not", null)
          .executeTakeFirst();
        const tools = call
          ? (await readVerticalRunTools(database, call.id)).map(({ tool }) => tool?.name)
          : [];
        throw new Error(
          `Voice qualification failed ${JSON.stringify({ ...observed, run: call?.status, tools })}`,
          { cause: error },
        );
      }
    },
  );
});
