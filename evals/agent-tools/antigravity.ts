import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { AntigravityHarnessDriver } from "@opensteer/harness-antigravity";
import { antigravityProfile as profile } from "./isolation.js";

/** Google's release, downloaded once and kept for the next run. */
export const antigravity = () =>
  new AntigravityHarnessDriver({
    nodeExecutable: process.execPath,
    runtimeCacheDirectory: join(dirname(profile), "runtime-cache"),
  });

/** Asks the person to sign in with Google, for evals alone. */
export async function signInToAntigravity(): Promise<void> {
  await mkdir(profile, { recursive: true, mode: 0o700 });
  const driver = antigravity();
  const context = {
    config: {},
    // Its own home, so that no other sign-in of this computer is read or changed.
    environment: { HOME: profile, PATH: "/usr/bin:/bin" },
    providerState: {
      continuationKey: "eval",
      kind: "isolated",
      privateStateRoot: profile,
      providerHomeDirectory: profile,
      store: { directory: profile, id: "eval" },
    },
    sourceId: driver.sources[0]!.sourceId,
    workingDirectory: profile,
    signal: AbortSignal.timeout(10 * 60_000),
  } as const;
  if ((await driver.tryPrepareFast()) === false) await driver.prepare(context);
  const started = await driver.authenticate(context, { methodId: "oauth-personal" });
  if (started.status === "pending") {
    const { challenge, result, submit } = started;
    if (challenge.kind !== "browser-code" || !submit)
      throw new Error("Google asks for something new");
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    try {
      if (process.platform === "darwin") execFile("/usr/bin/open", [challenge.authorizationUrl]);
      const code = await terminal.question(
        `Sign in with the Google account of your subscription, and copy the code it shows. If no page opened:\n\n${challenge.authorizationUrl}\n\nPaste the code here and press Enter: `,
      );
      await submit(code);
    } finally {
      terminal.close();
    }
    const outcome = await result;
    if (outcome.status !== "ready") throw new Error(outcome.detail);
  }
  const { status } = await driver.inspect({ ...context, signal: AbortSignal.timeout(120_000) });
  console.log(status === "ready" ? "Signed in for evals." : `Signed in, but Gemini is ${status}.`);
}
