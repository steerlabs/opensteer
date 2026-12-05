import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { z } from "zod";

const usage = `Usage: pnpm exec tsx apps/mobile/modules/remote-text-input/tests/native/serve-journey.ts [--help]

Local protocol-fixture coordinator for the custom Expo client native editing journey
(tests/native/journey.tsx). Proxies Metro on 127.0.0.1:18767 through 127.0.0.1:18766
and records events.jsonl under OPENSTEER_NATIVE_JOURNEY_EVIDENCE_DIR (default $TMPDIR).
Qualifies no real Host, phone producer or decoder; stop both servers after the job.

Open on device/simulator:
  com.opensteer.mobile://expo-development-client/?url=<encoded coordinator URL>

iOS VM journey:
  pnpm test:vm -- --mobile bash -c 'cd ../mobile; bash modules/remote-text-input/tests/native/run-ios.sh'

Android journey (under shared Android emulator lock, with coordinator + Metro running):
  apps/mobile/android/gradlew -p apps/mobile/android -I "$PWD/apps/mobile/modules/remote-text-input/tests/native/app-journey.gradle" :app:assembleDebug :app:assembleDebugAndroidTest
  adb -s <serial> shell am instrument -w -e class com.opensteer.remotetextinput.RemoteEditingJourneyTest com.opensteer.mobile.test/androidx.test.runner.AndroidJUnitRunner

Android keyboard recordings (:remote-text-input:assembleDebugAndroidTest):
  Launch com.opensteer.remotetextinput.NativeKeyboardRecorderActivity with --es case <name>
  (writes files/<name>.jsonl; NativeKeyboardControlActivity is a plain EditText control,
  boolean extra 'standard' drops NO_PERSONALIZED_LEARNING). Force-stop between cases.
`;

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  process.stdout.write(usage);
  process.exit(0);
}

const base = process.env.OPENSTEER_NATIVE_JOURNEY_EVIDENCE_DIR ?? tmpdir();
mkdirSync(base, { recursive: true });
const directory = mkdtempSync(path.join(base, "native-viewer-"));
const events: unknown[] = [];
const Event = z.object({
  type: z.string(),
  details: z.unknown(),
  platform: z.enum(["ios", "android"]),
  at: z.number(),
  fixtureTarget: z.literal(true),
});
const Manifest = z.looseObject({ launchAsset: z.looseObject({ url: z.url() }) });
const source = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
writeFileSync(
  path.join(directory, "metadata.json"),
  JSON.stringify(
    {
      source,
      target: "local protocol fixture; not full Host/browser/phone acceptance",
      nativeClient: "actual custom Expo client",
      port: 18766,
      metroPort: 18767,
    },
    null,
    2,
  ),
);
const server = createServer((request, response) => {
  void (async () => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1:18766");
    response.setHeader("content-type", "application/json");
    if (url.pathname === "/event") {
      let body = "";
      for await (const chunk of request) {
        body += String(chunk);
        if (body.length > 1_048_576) throw new Error("Fixture event is too large");
      }
      const event = Event.parse(JSON.parse(body));
      events.push(event);
      appendFileSync(path.join(directory, "events.jsonl"), JSON.stringify(event) + "\n");
      response.end("{}");
    } else if (url.pathname === "/events") {
      response.end(JSON.stringify({ directory, source, events }));
    } else {
      const platform =
        request.headers["expo-platform"] === "android" ||
        url.searchParams.get("platform") === "android"
          ? "android"
          : "ios";
      const upstream = await fetch(`http://127.0.0.1:18767/?platform=${platform}`, {
        headers: {
          accept: "application/expo+json",
          "expo-platform": platform,
          "expo-protocol-version": "1",
        },
      });
      if (!upstream.ok) throw new Error(`Metro manifest ${upstream.status}`);
      const manifest = Manifest.parse(await upstream.json());
      const bundle = new URL(manifest.launchAsset.url);
      bundle.pathname = "/apps/mobile/modules/remote-text-input/tests/native/journey.tsx.bundle";
      bundle.hostname = platform === "android" ? "10.0.2.2" : "127.0.0.1";
      manifest.launchAsset.url = bundle.toString();
      response.setHeader("content-type", "application/expo+json");
      response.setHeader("expo-protocol-version", "1");
      response.end(JSON.stringify(manifest));
    }
  })().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    appendFileSync(
      path.join(directory, "errors.jsonl"),
      JSON.stringify({ at: Date.now(), message }) + "\n",
    );
    response.statusCode = 500;
    response.end(JSON.stringify({ error: message }));
  });
});
server.listen(18766, "127.0.0.1", () =>
  process.stdout.write(`Native viewer fixture: ${directory}\n`),
);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
  process.once(signal, () => {
    server.close(() => process.exit(0));
    server.closeAllConnections();
  });
