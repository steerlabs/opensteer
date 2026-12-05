import { runIntegrationTests } from "./test-integration.js";

const usage = `Usage: ANDROID_SERIAL=emulator-5600 OPENSTEER_AGENT_PHONE_API=33 pnpm bench:phone-display

Benchmarks Agent Phone display streaming over LAN, 4G and weak-cell proxy profiles using
the real phone, Host, client and Playwright's pinned Chromium WebCodecs. Cleans up its
own Host, databases, browser and proxies; leaves the caller-owned emulator running.

Environment variables:
  ANDROID_SERIAL                  Required. Dedicated booted emulator serial (emulator-<port>)
  OPENSTEER_AGENT_PHONE_API       Emulator API level (e.g. 33, 36)
  OPENSTEER_PHONE_BENCH_WINDOW=1  Measure negotiated viewer credit
  OPENSTEER_PHONE_BENCH_WINDOWS   Comma-separated toggles (e.g. 0,1,0,1,0,1) on one boot
  OPENSTEER_PHONE_BENCH_OUT       External evidence directory outside the checkout
  OPENSTEER_PHONE_BENCH_IDLE_MS   Idle duration in ms (240000 for API 36 idle-keyframe check)

Notes:
  Android encoders may count MediaFormat KEY_I_FRAME_INTERVAL in frames rather than seconds,
  so compare payload and wire rates separately. Canvas age and swipe-to-frame time are not
  screen or input latency.
`;

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  process.stdout.write(usage);
  process.exit(0);
}

// The caller owns a dedicated emulator. Never select an incidental connected phone.
if (!/^emulator-\d+$/u.test(process.env.ANDROID_SERIAL ?? ""))
  throw new Error(
    "Set ANDROID_SERIAL to a dedicated, booted Agent Phone emulator (e.g. ANDROID_SERIAL=emulator-5600). Run with --help for options.",
  );
await runIntegrationTests({
  config: "scripts/phone-display.vitest.config.ts",
  environment: process.env,
});
