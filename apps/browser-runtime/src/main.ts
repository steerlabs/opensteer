import {
  BrowserRuntime,
  BrowserRuntimeServer,
  BrowserRuntimeError,
  Ed25519AttachTicketVerifier,
  defaultAttachTicketReplayLedgerPath,
  poolPageRetireBlockers,
  sessionFilesRoot,
  type BrowserRuntimeOptions,
} from "@opensteer/browser-runtime-core";
import type { BrowserAttachPublicKey } from "@opensteer/protocol";
import { RunnerBootIdSchema, type RunnerDescriptor } from "@opensteer/protocol";
import {
  BrowserModuleRelay,
  FileRunnerIdentityStore,
  LocalBrowserRuntimeBridge,
  MediaUplink,
  RunnerDataDirectoryLock,
  RunnerModuleConnection,
  keepRuntimeMediaPipe,
  moduleReadiness,
  type RunnerModuleStream,
} from "@opensteer/runner-client";
import { createPublicKey, randomUUID, type KeyObject } from "node:crypto";
import { PlaywrightChromiumLauncher } from "./browser/playwright-launcher.js";
import { readBrowserRuntimeConfig } from "./config.js";
import { acquireProfileRootLock } from "./profile-root-lock.js";
import { shutdownSignals } from "@opensteer/shared/processControl";
import { withTimeout } from "@opensteer/shared/withTimeout";

async function main(): Promise<void> {
  const config = readBrowserRuntimeConfig();
  const releaseRoot = await acquireProfileRootLock(config.profileRoot);
  try {
    await start(config);
  } catch (error) {
    releaseRoot();
    throw error;
  }
}

async function start(config: ReturnType<typeof readBrowserRuntimeConfig>): Promise<void> {
  const publicKeys = new Map(config.publicKeys);
  const staticKeyIds = new Set(publicKeys.keys());
  const relayKeyIds = new Set<string>();
  const ticketVerifier = await Ed25519AttachTicketVerifier.create({
    // A pooled runtime's tickets carry the pool fence they were issued under.
    ...(config.pool ? { pooled: true as const } : {}),
    replayLedgerPath: defaultAttachTicketReplayLedgerPath(config.profileRoot),
    resolvePublicKey: (keyId) => publicKeys.get(keyId) ?? null,
  });
  const launcher = new PlaywrightChromiumLauncher({
    probePasskeys: true,
    onNativeOpenTiming: (timing) =>
      process.stdout.write(
        `${JSON.stringify({ event: "browser.native.open.timing", ...timing })}\n`,
      ),
    chromiumSandbox: config.chromiumSandbox,
    executablePath: config.executablePath,
    headless: config.headless,
    ...(config.proxyUrl ? { proxyUrl: config.proxyUrl } : {}),
    // Pooled guest only (M5/M7): track progress-bounded transfer holds for idle park retirement;
    // ordinary self-hosted and Mac Homes leave this unset so their launcher behavior is unchanged.
    ...(config.pool ? { pooledTransfers: true } : {}),
    // A pool guest's pages reach nothing in the guest itself: only its slot's proxy.
    preserveLoopbackBypass:
      config.bridgeToken !== undefined && config.relay === undefined && config.pool === undefined,
  });
  await launcher.prepare();
  const runtimeOptions: BrowserRuntimeOptions = {
    memoryBudgetBytes: config.memoryBudgetBytes,
    localProfiles: { root: config.profileRoot },
    launcher,
    onOpenTiming: (timing) =>
      process.stdout.write(
        `${JSON.stringify({ event: "browser.session.open.timing", ...timing })}\n`,
      ),
    onSleepPass: (counts) =>
      process.stdout.write(`${JSON.stringify({ event: "browser.sleep.pass", ...counts })}\n`),
    onPageDiagnostic: (diagnostic) => process.stdout.write(`${JSON.stringify(diagnostic)}\n`),
    onHostCleanupFailure: ({ kind, stage, error }) =>
      process.stderr.write(
        `${JSON.stringify({ event: "browser.host.cleanup.failed", kind, stage, code: error instanceof BrowserRuntimeError ? error.code : "internal" })}\n`,
      ),
    runtimeId: config.runtimeId,
    sessionFilesRoot: sessionFilesRoot(config.profileRoot),
    ticketVerifier,
    // A pool guest (pool-runtime-in-guest.md, decision 2): the control is built from the boot
    // values, with the floor as its starting high-water mark.
    ...(config.pool
      ? {
          pool: {
            controllerKey: config.pool.controllerKey,
            probePage: (page, phase) => poolPageRetireBlockers(page, phase),
            boot: { slot: config.pool.slot, floor: config.pool.floor },
          },
        }
      : {}),
  };
  const runtime = new BrowserRuntime(runtimeOptions);
  const server = new BrowserRuntimeServer({
    ...(config.bridgeToken
      ? {
          relayBridge: {
            token: config.bridgeToken,
            updateAttachKeys: (keys: readonly BrowserAttachPublicKey[]) => {
              const next = new Map<string, KeyObject>();
              for (const entry of keys) {
                const key = createPublicKey(entry.publicKeyPem);
                if (key.type !== "public" || key.asymmetricKeyType !== "ed25519") {
                  throw new Error("The relay supplied a non-Ed25519 browser attach key.");
                }
                const configured = publicKeys.get(entry.keyId);
                if (staticKeyIds.has(entry.keyId) && configured && !configured.equals(key)) {
                  throw new Error("The relayed browser attach key conflicts with a static key.");
                }
                next.set(entry.keyId, key);
              }
              for (const keyId of relayKeyIds) {
                if (!staticKeyIds.has(keyId)) publicKeys.delete(keyId);
              }
              relayKeyIds.clear();
              for (const [keyId, key] of next) {
                if (!staticKeyIds.has(keyId)) {
                  publicKeys.set(keyId, key);
                  relayKeyIds.add(keyId);
                }
              }
            },
          },
        }
      : {}),
    host: config.host,
    port: config.port,
    runtime,
  });
  await runtime.prepare();
  const address = await server.start();

  const relay = await (async () => {
    try {
      return config.relay
        ? await startBrowserRelay({
            bridgeToken: config.relay.bridgeToken,
            controlCaPath: config.relay.controlCaPath,
            dataDirectory: config.relay.dataDirectory,
            enrollmentToken: config.relay.enrollmentToken,
            hostUrl: config.relay.hostUrl,
            headless: config.headless,
            passkeys: launcher.passkeys,
            localPort: address.port,
            name: config.relay.name,
            mode: config.relay.mode,
            runtimeId: config.runtimeId,
          })
        : undefined;
    } catch (error) {
      await server.close();
      throw error;
    }
  })();

  let closing: Promise<void> | undefined;
  /**
   * TS17: the stop's work (the relay ended, every session closed and every profile saved by its
   * own Chromium, the servers closed), each step within its bound; then this process exits. It
   * never waits on a handle the stop does not own (a just-launched Chromium's helper still holding
   * a pipe, a library's close timer). What could not be confirmed is said in one line.
   */
  const close = () =>
    (closing ??= (async () => {
      const started = performance.now();
      const unconfirmed: string[] = [];
      const step = async (name: string, work: Promise<void> | undefined, boundMs: number) => {
        if (!work) return;
        const finished = await withTimeout(
          work.then(() => true),
          boundMs,
          {
            timeoutError: () => new Error(`${name} did not finish`),
          },
        ).catch((error: unknown) => {
          if (error instanceof Error && error.message === `${name} did not finish`) return false;
          throw error;
        });
        if (!finished) unconfirmed.push(name);
      };
      try {
        await step("relay", relay?.close(), relayStopMs);
        // The runtime's own shutdown bounds the saving of profiles; it is not shortened here.
        await server.close();
      } catch (error) {
        fail(error);
      } finally {
        process.stdout.write(
          `${JSON.stringify({
            event: "browser-runtime.stopped",
            elapsedMs: Math.round(performance.now() - started),
            ...(unconfirmed.length ? { unconfirmed } : {}),
            ...(process.getActiveResourcesInfo().length
              ? { leftHandles: [...new Set(process.getActiveResourcesInfo())] }
              : {}),
          })}\n`,
        );
        // The OS closes the root-lock descriptor when this process exits.
        exitAfterOutput(process.exitCode === undefined ? 0 : Number(process.exitCode));
      }
    })());
  for (const signal of shutdownSignals) process.once(signal, () => void close());
  // Another process reclaimed the data directory lease: this runtime no longer
  // owns the profile root it is relaying, so it stops and says why.
  relay?.onLost((reason) => {
    fail(reason);
    void close();
  });
  process.stdout.write(
    `${JSON.stringify({ event: "browser-runtime.ready", host: address.host, port: address.port })}\n`,
  );
}

/**
 * Turns this process into a browser-only Runner.
 *
 * It enrolls with the Host like any other computer, opens the browser module's
 * stream, and drives its own Chromium back through the loopback bridge it just
 * started. Nothing about the Host has to know where this process is.
 */
async function startBrowserRelay(options: {
  readonly bridgeToken: string;
  readonly controlCaPath: string | undefined;
  readonly dataDirectory: string;
  readonly enrollmentToken: string | undefined;
  readonly hostUrl: URL;
  readonly headless: boolean;
  readonly passkeys: 1 | undefined;
  readonly localPort: number;
  readonly name: string;
  readonly mode: import("@opensteer/core").RuntimeMode;
  readonly runtimeId: string;
}): Promise<{
  close(): Promise<void>;
  onLost(listener: (reason: Error) => void): void;
}> {
  const lock = await RunnerDataDirectoryLock.acquire(options.dataDirectory);
  const identityStore = new FileRunnerIdentityStore({
    dataDirectory: options.dataDirectory,
    environmentless: true,
  });
  const identity = await identityStore.loadOrCreate();
  const bridge = new LocalBrowserRuntimeBridge({
    bridgeToken: options.bridgeToken,
    runtimeId: options.runtimeId,
    url: new URL(`http://127.0.0.1:${options.localPort}`),
  });
  const capabilities = await bridge.capabilities();
  // Pictures go to the Host over the media uplink, as a Runner's do: the Host's ticket opens it,
  // and this runtime's `/v1/media` pipe feeds it.
  const uplink = new MediaUplink({
    transport: {
      hostOrigin: options.hostUrl,
      mode: options.mode,
      ...(options.controlCaPath ? { controlCaPath: options.controlCaPath } : {}),
    },
    requestTicket: () => module.requestMediaUplinkTicket(),
    onLog: (message, fields) =>
      process.stdout.write(
        `${JSON.stringify({ ...fields, event: "browser-runtime.relay", message })}\n`,
      ),
  });
  const module = new BrowserModuleRelay(bridge, false, {
    onMediaUplinkTicket: (ticket) => void uplink.connectWithTicket(ticket),
  });
  let attachedStream: RunnerModuleStream | undefined;
  let mediaPipe: { close(): void } | undefined;
  const bootId = RunnerBootIdSchema.parse(`rbt_${randomUUID()}`);
  const connection = new RunnerModuleConnection({
    bootId,
    ...(options.controlCaPath ? { controlCaPath: options.controlCaPath } : {}),
    descriptor: (current): RunnerDescriptor => ({
      bootId,
      capabilities: [],
      modules: {
        browser: {
          runtimeId: options.runtimeId,
          ...capabilities,
          stateImport: true,
          fileStaging: true,
          cdpBoundary: 1,
          ...(options.headless ? { editing: 2 as const, clipboard: true } : {}),
          sharedControl: 1,
          navigationVersion: 1,
          navigationAttributionVersion: 1,
          tabRestoreVersion: 1,
          surfaceState: 1,
          popupFollowVersion: 1,
          ...(options.passkeys ? { passkeys: options.passkeys } : {}),
        },
      },
      name: options.name,
      runnerId: current.runnerId,
      runnerKind: "local",
      runtimeVersion: "0.0.0",
    }),
    ...(options.enrollmentToken ? { enrollmentToken: options.enrollmentToken } : {}),
    hostOrigin: options.hostUrl,
    identity,
    identityStore,
    logger: {
      error: (message, context) =>
        process.stderr.write(
          `${JSON.stringify({ ...context, event: "browser-runtime.relay", message })}\n`,
        ),
      info: (message, context) =>
        process.stdout.write(
          `${JSON.stringify({ ...context, event: "browser-runtime.relay", message })}\n`,
        ),
    },
    module: "browser",
    mode: options.mode,
    onStream: async (stream) => {
      attachedStream = stream;
      uplink.activate();
      await module.attach(stream);
      if (attachedStream !== stream) return;
      mediaPipe = keepRuntimeMediaPipe({
        bridge,
        onPipe: (pipe) => uplink.setRuntimeMediaPipe(pipe),
        onRecord: (record) => uplink.sendRecord(record),
      });
    },
    onStreamClosed: () => {
      attachedStream = undefined;
      mediaPipe?.close();
      mediaPipe = undefined;
      uplink.deactivate();
      module.detach();
    },
    onStreamFrame: (frame, isBinary) => module.handleFrame(frame, isBinary),
    readiness: () => moduleReadiness("browser", "ready"),
  });
  const stop = new AbortController();
  const run = connection.run(stop.signal);
  return {
    close: async () => {
      stop.abort();
      await run;
      await lock.release();
    },
    onLost: (listener) => lock.onLost(listener),
  };
}

/** How long ending the relay to the Host may take before the stop goes on without it. */
const relayStopMs = 5_000;

/** Exits once what was written has reached the pipe, or a moment after: nothing else holds it. */
function exitAfterOutput(code: number): void {
  const exit = () => process.exit(code);
  setTimeout(exit, 1_000).unref();
  process.stdout.write("", () => process.stderr.write("", exit));
}

function fail(error: unknown): void {
  const message = error instanceof Error ? error.message : "Unknown browser runtime failure.";
  // A failed shutdown aggregates each profile's own failure; the operator needs those.
  const causes =
    error instanceof AggregateError
      ? error.errors.map((cause: unknown) =>
          cause instanceof Error ? cause.message : String(cause),
        )
      : [];
  process.stderr.write(
    `${JSON.stringify({ event: "browser-runtime.failed", message, ...(causes.length ? { causes } : {}) })}\n`,
  );
  process.exitCode = 1;
}

void main().catch(fail);
