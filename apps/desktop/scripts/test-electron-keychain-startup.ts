import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as setTimeoutAsync } from "node:timers/promises";

/**
 * Starts the built app in a real Electron whose keychain is late, refuses, or never answers.
 *
 * The app once gave the keychain 5 s. On a Mac where it took 10, every launch ended on "Opensteer
 * couldn't start", for good. Units prove each part; this proves the app's own startup waits, opens
 * with either answer, and can still be quit. Build first: `pnpm --filter @opensteer/desktop build`.
 */
const desktop = path.resolve(import.meta.dirname, "..");
const electron = String(createRequire(import.meta.url)("electron"));
// Native builds go by Go's names.
const architecture = process.arch === "x64" ? "amd64" : process.arch;
const lateMs = 8_000;
const root = realpathSync(mkdtempSync(path.join(tmpdir(), "opensteer-keychain-startup-")));

// The app checks that its Home's runtime is there. No Home starts here, so the folder is enough.
const resources = path.join(root, "resources");
const supervisor = path.join(resources, "process-supervisor", "opensteer-process-supervisor");
mkdirSync(path.join(resources, "personal-runtime"), { recursive: true });
mkdirSync(path.dirname(supervisor));
copyFileSync(
  path.join(
    desktop,
    "generated-native",
    `${process.platform}-${architecture}`,
    path.basename(supervisor),
  ),
  supervisor,
);
writeFileSync(
  path.join(path.dirname(supervisor), "release.json"),
  JSON.stringify({
    architecture,
    binarySha256: createHash("sha256").update(readFileSync(supervisor)).digest("hex"),
    operatingSystem: process.platform,
    schemaVersion: 1,
  }),
);

/** The process group of each app started here. */
const groups: number[] = [];

interface Diagnostic {
  readonly event: string;
  readonly [field: string]: unknown;
}

/**
 * Runs the app and answers with what it reported and how it ended. The system ends it once `until`
 * is reported; without that, it ends by itself.
 */
async function launch(
  keychain: string,
  options: { readonly press?: string; readonly until?: string } = {},
) {
  const child = spawn(
    electron,
    [
      ...(process.platform === "linux" ? ["--no-sandbox"] : []),
      "--require",
      path.join(import.meta.dirname, "test-support", "stand-in-keychain.cjs"),
      path.join(desktop, "dist", "main.js"),
    ],
    {
      env: {
        ...process.env,
        OPENSTEER_DESKTOP_MODE: "development",
        OPENSTEER_DESKTOP_NATIVE_FS_HELPER: path.resolve(
          desktop,
          "../runner/native-fs-helper/opensteer-native-fs",
        ),
        OPENSTEER_DESKTOP_PERSONAL_RELEASE_DIR: path.join(resources, "personal-runtime"),
        OPENSTEER_DESKTOP_TRIAL_ROOT: path.join(root, keychain),
        OPENSTEER_TEST_KEYCHAIN: keychain,
        ...(options.press ? { OPENSTEER_TEST_PRESS: options.press } : {}),
      },
      // A process group of its own: its helpers are in it too, by whatever name they go.
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  groups.push(child.pid!);
  const reported: Diagnostic[] = [];
  const output: string[] = [];
  let toldToEnd = 0;
  const read = (line: string) => {
    output.push(line);
    let diagnostic: Diagnostic;
    try {
      diagnostic = JSON.parse(line) as Diagnostic;
    } catch {
      return; // Chromium's own words.
    }
    reported.push(diagnostic);
    if (toldToEnd || diagnostic.event !== options.until) return;
    toldToEnd = performance.now();
    child.kill("SIGTERM");
  };
  createInterface({ input: child.stdout }).on("line", read);
  createInterface({ input: child.stderr }).on("line", read);
  let late = false;
  const deadline = setTimeout(() => {
    late = true;
    child.kill("SIGKILL");
  }, 60_000);
  const [code, signal] = (await once(child, "exit")) as [number | null, NodeJS.Signals | null];
  clearTimeout(deadline);
  const said = `keychain ${keychain}:\n${output.join("\n")}`;
  assert(!late, `the app never ended. ${said}`);
  const find = (event: string) => reported.find((diagnostic) => diagnostic.event === event);
  assert.equal(find("desktop.failed"), undefined, said);
  return { code, find, quitMs: performance.now() - toldToEnd, said, signal };
}

/** What is still running of the apps this test started, helpers included. */
function leftBehind(): string {
  const { status, stdout } = spawnSync("pgrep", ["-g", groups.join(",")], { encoding: "utf8" });
  assert(status === 0 || status === 1, "pgrep could not look");
  return stdout.trim();
}

try {
  const [late, refused, never] = await Promise.all([
    launch(String(lateMs), { until: "test.screen" }),
    launch("refused", { press: "Start Opensteer on this computer" }),
    launch("never", { until: "test.asked" }),
  ]);

  // Late: it says so, takes that back, and opens as if nothing happened.
  const answered = late.find("desktop.protected-storage.answered");
  assert.equal(answered?.available, true, late.said);
  assert(Number(answered.elapsedMs) > 5_000, "the key was not late");
  assert.match(String(late.find("test.asked")?.message), /^Waiting for /u, late.said);
  assert.equal(late.find("test.screen")?.title, "Welcome to Opensteer", late.said);
  assert.equal(late.code, 0, late.said);

  // Refused: it still opens, and trying opens the app again, which is what asks macOS again.
  assert.equal(refused.find("desktop.protected-storage.answered")?.available, false, refused.said);
  assert.equal(refused.find("test.screen")?.title, "Welcome to Opensteer", refused.said);
  assert(refused.find("test.relaunched"), refused.said);
  assert.equal(refused.code, 0, refused.said);

  // Never: told to quit, it ends itself, without waiting for the key and with nothing left behind.
  assert.equal(never.find("desktop.protected-storage.answered"), undefined, never.said);
  assert.equal(never.signal, "SIGKILL", never.said);
  assert(never.quitMs < 10_000, `quitting while waiting took ${Math.round(never.quitMs)} ms`);
  for (let tries = 0; leftBehind() && tries < 50; tries += 1) await setTimeoutAsync(100);
  assert.equal(leftBehind(), "", "processes stayed after their app ended");

  process.stdout.write(
    `keychain startup: a key ${lateMs} ms late, a refused one and one never given all behaved.\n`,
  );
} finally {
  // One that failed leaves the others running, and a helper holds this process's pipes open.
  for (const group of groups) {
    try {
      process.kill(-group, "SIGKILL");
    } catch {
      // Nothing of it is left.
    }
  }
  rmSync(root, { force: true, recursive: true });
}
