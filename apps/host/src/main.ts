import { performance } from "node:perf_hooks";
import {
  personalMovedAwayLine,
  personalUpgradeHeartbeatLine,
  personalUpgradeProgressLine,
} from "@opensteer/protocol/desktop";
import { parseHostConfig } from "@opensteer/config";
import { hostStopper } from "./runtime/host-stop.js";
import { createHostRuntime } from "./runtime/runtime.js";
import { startFailure } from "./runtime/start-failure.js";
import { defaultPlugins } from "@opensteer/plugin-engine-catalog/defaults";
import { shutdownSignals, startedDirectly } from "@opensteer/shared/processControl";
import { outliveUnheardFailures } from "@opensteer/shared/unheardFailures";

export async function main(environment: NodeJS.ProcessEnv = process.env): Promise<void> {
  let config: ReturnType<typeof parseHostConfig>;
  try {
    config = parseHostConfig(environment);
  } finally {
    delete environment.OPENSTEER_AUTH_SECRET;
    delete environment.OPENSTEER_AUTH_SECRET_FILE;
    delete environment.OPENSTEER_DATABASE_URL;
    delete environment.OPENSTEER_DATABASE_URL_FILE;
    delete environment.OPENSTEER_INITIAL_OWNER_ENROLLMENT_TOKEN;
    delete environment.OPENSTEER_INITIAL_OWNER_ENROLLMENT_TOKEN_FILE;
    delete environment.OPENSTEER_INITIAL_OWNER_ENROLLMENT_TOKEN_DIGEST;
    delete environment.OPENSTEER_INITIAL_OWNER_ENROLLMENT_TOKEN_DIGEST_FILE;
    delete environment.OPENSTEER_NATIVE_MODEL_API_KEY;
    delete environment.OPENSTEER_NATIVE_MODEL_API_KEY_FILE;
    delete environment.OPENSTEER_INITIAL_MAIN_RUNNER_ENROLLMENT_TOKEN;
    delete environment.OPENSTEER_INITIAL_MAIN_RUNNER_ENROLLMENT_TOKEN_FILE;
    delete environment.OPENSTEER_INITIAL_BROWSER_RUNNER_ENROLLMENT_TOKEN;
    delete environment.OPENSTEER_INITIAL_BROWSER_RUNNER_ENROLLMENT_TOKEN_FILE;
    delete environment.OPENSTEER_INITIAL_MESSAGING_RUNNER_ENROLLMENT_TOKEN;
    delete environment.OPENSTEER_INITIAL_MESSAGING_RUNNER_ENROLLMENT_TOKEN_FILE;
    delete environment.OPENSTEER_LOCAL_OWNER_CLAIM_TOKEN;
    delete environment.OPENSTEER_MESSAGING_DEMAND_TOKEN;
    delete environment.OPENSTEER_MANAGED_HOME_OIDC_CLIENT_SECRET;
    delete environment.OPENSTEER_MANAGED_HOME_OIDC_CLIENT_SECRET_FILE;
    delete environment.OPENSTEER_PROBLEM_REPORTS_TOKEN;
    delete environment.OPENSTEER_PROBLEM_REPORTS_TOKEN_FILE;
  }
  let lastProgressAt = -Infinity;
  let lastStage: string | undefined;
  const runtime = await createHostRuntime(config, {
    defaultBrowserProfileName: "Personal",
    pluginCatalog: {
      defaults: defaultPlugins,
      ...(config.pluginCatalogUrl ? { url: config.pluginCatalogUrl } : {}),
    },
    onPersonalUpgradeHeartbeat: () => {
      process.stdout.write(`${personalUpgradeHeartbeatLine}\n`);
    },
    onPersonalMovedAway: () => {
      process.stdout.write(`${personalMovedAwayLine}\n`);
    },
    // Before the Host listens nothing else says a long update is under way, on any Home.
    onDatabaseMigration: (step, of) => {
      process.stdout.write(`Updating your Home's database: step ${step} of ${of}\n`);
    },
    onPersonalUpgradeBatch: (stage) => {
      const now = performance.now();
      if (stage === lastStage && now - lastProgressAt < 1_000) return;
      lastProgressAt = now;
      lastStage = stage;
      // The stage lets the desktop name it if the conversion stalls or stops.
      process.stdout.write(`${personalUpgradeProgressLine}: ${stage}\n`);
    },
    logger: {
      level: config.mode === "development" ? "debug" : "info",
      redact: [
        "req.headers.authorization",
        "req.headers.cookie",
        "res.headers.set-cookie",
        "body.accessToken",
        "body.grant",
        "body.password",
        "body.token",
        "body.verifier",
      ],
      serializers: { req: safeRequestLog },
    },
  });
  const address = await runtime.listen();
  runtime.app.log.info({ address }, "Opensteer Host listening");

  outliveUnheardFailures((failure) =>
    runtime.app.log.error({ failure }, "A failure nobody waited for"),
  );
  const stopper = hostStopper(runtime);
  for (const signal of shutdownSignals) process.once(signal, () => stopper.signal(signal));
  // Sent by this release's own update script right before it stops this Host (deploy/home/common.sh).
  if (process.platform !== "win32") process.on("SIGUSR2", () => runtime.leaveToUpdate());
  // Only a Host that fences its database with the lifetime lock can lose it.
  if ("authorityLost" in runtime)
    void runtime.authorityLost.then((error) => stopper.authorityLost(error));
}

function safeRequestLog(request: { readonly method?: unknown; readonly url?: unknown }) {
  const rawUrl = typeof request.url === "string" ? request.url : "";
  return {
    method: typeof request.method === "string" ? request.method : undefined,
    path: rawUrl
      .replace(/(\/media\/|\/v1\/browser\/connect\/)[^/?]+/giu, "$1[redacted]")
      .split("?", 1)[0],
  };
}

if (startedDirectly(import.meta.url)) {
  main().catch((error: unknown) => {
    process.stderr.write(`${startFailure(error)}\n`);
    process.exitCode = 1;
  });
}
