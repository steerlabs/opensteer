import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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

interface Diagnostic {
  readonly event: string;
  readonly [field: string]: unknown;
}

/** Runs the app until `until`, then has the system end it, and answers with what it reported. */
async function launch(keychain: string, until: (diagnostic: Diagnostic) => boolean) {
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
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const reported: Diagnostic[] = [];
  const output: string[] = [];
  let endedAt = 0;
  const read = (line: string) => {
    output.push(line);
    if (!line.startsWith("{")) return;
    const diagnostic = JSON.parse(line) as Diagnostic;
    reported.push(diagnostic);
    if (endedAt || !until(diagnostic)) return;
    endedAt = performance.now();
    child.kill("SIGTERM");
  };
  createInterface({ input: child.stdout }).on("line", read);
  createInterface({ input: child.stderr }).on("line", read);
  const deadline = setTimeout(() => child.kill("SIGKILL"), 60_000);
  await once(child, "exit");
  clearTimeout(deadline);
  assert(endedAt, `keychain ${keychain}: the app never got there.\n${output.join("\n")}`);
  return { quitMs: performance.now() - endedAt, reported };
}

const windowLoaded = ({ event, phase }: Diagnostic) =>
  event === "desktop.window.load" && phase === "finished";
const answerIn = (reported: readonly Diagnostic[]) =>
  reported.find(({ event }) => event === "desktop.protected-storage.answered");

try {
  const [late, refused, never] = await Promise.all([
    launch(String(lateMs), windowLoaded),
    launch("refused", windowLoaded),
    launch("never", ({ event }) => event === "desktop.protected-storage.waiting"),
  ]);
  assert.equal(answerIn(late.reported)?.available, true);
  assert(Number(answerIn(late.reported)?.elapsedMs) > 5_000, "the key was not late");
  assert.equal(answerIn(refused.reported)?.available, false);
  assert.equal(answerIn(never.reported), undefined);
  assert(never.quitMs < 10_000, `quitting while waiting took ${Math.round(never.quitMs)} ms`);
  for (const { reported } of [late, refused, never])
    assert.equal(
      reported.find(({ event }) => event === "desktop.failed"),
      undefined,
    );
  process.stdout.write(
    `keychain startup: a key ${lateMs} ms late, a refused one and one never given all behaved.\n`,
  );
} finally {
  rmSync(root, { force: true, recursive: true });
}
