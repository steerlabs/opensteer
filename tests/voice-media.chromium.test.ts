import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright-core";
import { expect, it, onTestFinished } from "vitest";
import type { exerciseCall } from "./voice-media-peer.test-support.js";

// A real WebRTC connection without a login, physical microphone or speech model.
it("silences an unverified voice answer until the agent actually speaks", async () => {
  const script = await build({
    entryPoints: [fileURLToPath(new URL("./voice-media-peer.test-support.ts", import.meta.url))],
    bundle: true,
    write: false,
    format: "iife",
    globalName: "voicePeer",
    platform: "browser",
  });
  const browser = await chromium.launch();
  onTestFinished(() => browser.close());
  const page = await browser.newPage();
  await page.route("https://voice.invalid/**", (route) =>
    route.fulfill({ contentType: "text/html", body: "<button>Talk</button>" }),
  );
  await page.goto("https://voice.invalid/");
  await page.addScriptTag({ content: script.outputFiles[0]!.text });
  await page.getByRole("button").click();
  const call = await page.evaluateHandle<Awaited<ReturnType<typeof exerciseCall>>>(
    "voicePeer.exerciseCall()",
  );
  await page.waitForFunction((peer) => peer.audible(), call);
  await call.evaluate((peer) => {
    peer.request();
    peer.receipt("previous");
  });
  await page.waitForFunction(
    (peer) => peer.events.some((e) => e.type === "spoke") && !peer.audible(),
    call,
  );
  await call.evaluate((peer) => peer.receipt("current"));
  await page.waitForFunction(
    (peer) => peer.events.some((e) => e.type === "delivery" && e.confirmed),
    call,
  );
  expect(await call.evaluate((peer) => peer.audible())).toBe(false);
  await call.evaluate((peer) => peer.reply());
  await page.waitForFunction(
    (peer) => peer.audible() && peer.events.some((e) => e.type === "speaking"),
    call,
  );
  expect(await call.evaluate((peer) => peer.close())).toEqual({
    captions: ["This is the agent"],
    deliveries: [false, true],
    microphone: "ended",
    players: 0,
    stops: 1,
  });
});
