import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseHostConfig } from "@opensteer/config";
import { createId } from "@opensteer/core";
import { createDatabase } from "@opensteer/database";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { freePort } from "@opensteer/shared/test-support/loopbackPort";
import { expect, it, vi } from "vitest";
import { stopHost } from "./host-stop.js";
import { createHostRuntime } from "./runtime.js";

it("ends a call its Account does not answer when it stops, instead of waiting for it", async (context) => {
  const clone = await cloneTestDatabase("host");
  context.onTestFinished(() => clone.drop());
  const dataDirectory = await mkdtemp(join(tmpdir(), "opensteer-host-stop-"));
  context.onTestFinished(() => rm(dataDirectory, { recursive: true, force: true }));
  const issuer = "https://accounts.host-stop.invalid";
  const database = createDatabase({ connectionString: clone.url, maxConnections: 1 });
  await database
    .insertInto("personalRemoteAccountLink")
    .values({
      singletonKey: "opensteer-account",
      accountOperation: null,
      challengeId: `phc_${randomUUID()}`,
      grantId: `phg_${randomUUID()}`,
      issuer,
      hostCredential: `osc_${"a".repeat(43)}`,
      linkGeneration: "n".repeat(43),
      state: "active",
      subject: `acct_${randomUUID()}`,
      linkedAt: new Date(),
      updatedAt: new Date(),
    })
    .execute();
  await database.destroy();
  const port = await freePort();
  // The Account took the Host's identity and never answers: only a signal ends that call.
  let publication: AbortSignal | undefined;
  const directory: typeof fetch = (url, init) => {
    if (String(url) !== `${issuer}/v1/host/authority`)
      return Promise.resolve(new Response(null, { status: 404 }));
    const signal = init!.signal!;
    publication = signal;
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  };
  const runtime = await createHostRuntime(
    {
      ...parseHostConfig({
        OPENSTEER_MODE: "development",
        OPENSTEER_DEPLOYMENT_KIND: "personal",
        OPENSTEER_DATABASE_URL: clone.url,
        OPENSTEER_AUTH_SECRET: randomBytes(48).toString("base64url"),
        OPENSTEER_LOCAL_OWNER_CLAIM_TOKEN: randomBytes(32).toString("base64url"),
        OPENSTEER_LOCAL_PASSWORD_ENABLED: "false",
        OPENSTEER_HOST_DATA_DIR: dataDirectory,
        OPENSTEER_PORT: String(port),
        OPENSTEER_BIND_ADDRESS: "127.0.0.1",
        OPENSTEER_CANONICAL_ORIGIN: `http://127.0.0.1:${port}`,
        OPENSTEER_HOSTING_ENVIRONMENT_ID: createId("environment"),
        OPENSTEER_AGENT_HOME: join(dataDirectory, "home"),
      }),
      personalAccountIssuer: new URL(issuer),
    },
    {
      accountControlFetch: async () => new Response(null, { status: 404 }),
      accountDirectoryFetch: directory,
      logger: false,
    },
  );
  context.onTestFinished(() => runtime.close());
  await runtime.listen();
  await vi.waitFor(() => expect(publication).toBeDefined());

  const exit = vi.fn();
  await stopHost(runtime, "SIGTERM", exit);

  expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  // The stop ended it, not the call's own time limit, which is longer than a Host has to stop.
  expect(publication!.reason).toMatchObject({ name: "AbortError" });
});
