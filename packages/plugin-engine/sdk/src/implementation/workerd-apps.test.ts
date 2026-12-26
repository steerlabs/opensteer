import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit, Redacted, Scope } from "effect";
import { expect, it, vi, type TestContext } from "vitest";
import { filesystemBlobStore, workerdApps } from "../node.ts";
import { createAppRuntime } from "./runtime.ts";

/** A build by a runtime with this bundle and folder of its own, neither of which starts workerd. */
async function build(test: TestContext, bundle: string, directory: string) {
  vi.stubEnv("PLUGIN_ENGINE_WORKER_BUNDLE", bundle);
  test.onTestFinished(() => void vi.unstubAllEnvs());
  const scope = await Effect.runPromise(Scope.make());
  test.onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  const blobs = filesystemBlobStore({ directory: `${bundle}.blobs` });
  const { runtime } = await Effect.runPromise(
    Effect.provideService(
      workerdApps({
        directory,
        blobs,
        pluginEngine: Effect.never,
        encryptionKey: Redacted.make("a".repeat(64)),
      }),
      Scope.Scope,
      scope,
    ),
  );
  return createAppRuntime({ runtime, blobs }).build({
    files: [{ path: "index.ts", content: "export default {}" }],
  } as never);
}

it("says what keeps the app runtime from starting when a build fails for it", async (test) => {
  const root = await mkdtemp(join(tmpdir(), "workerd-apps-"));
  test.onTestFinished(() => rm(root, { recursive: true, force: true }));
  // One of its own files is not there.
  const bundle = join(root, "bridge.json");
  await expect(build(test, bundle, join(root, "workerd"))).rejects.toMatchObject({
    stage: "compile",
    message: expect.stringContaining(bundle),
  });
  // It is, and the runtime cannot start: a file is where its folder goes.
  await writeFile(bundle, JSON.stringify({ runtime: [], compiler: [] }));
  await expect(build(test, bundle, join(bundle, "workerd"))).rejects.toMatchObject({
    stage: "compile",
    message: expect.stringContaining("Failed to create directory"),
  });
});
