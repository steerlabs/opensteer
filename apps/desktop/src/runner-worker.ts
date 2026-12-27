import { ExitReportSchema, type ExitReport, type ExitControl } from "@opensteer/protocol";
import { networkCredentialSecrets, safeMessage } from "@opensteer/shared/safeMessage";
import {
  runRunnerDaemon,
  type MediaMessagePort,
  type RunnerShutdownProof,
} from "@opensteer/runner";
import { refuseInspectorSignal } from "./supervisor/inspector-signal.js";
import {
  RunnerWorkerEnginesRecheckMessageSchema,
  RunnerWorkerPowerMessageSchema,
  RunnerWorkerSecretsMessageSchema,
  RunnerWorkerWakeMessageSchema,
} from "./supervisor/runner-worker-secrets.js";

// Before the Runner holds any credential in memory.
refuseInspectorSignal(process);

const shutdown = new AbortController();
const parent = process.parentPort;

if (!parent)
  throw new Error("The local Runner worker must be launched as an Electron utility process.");

interface RunnerWorkerBootstrap {
  readonly browserExit?: true;
  readonly secrets: Readonly<Record<string, string>>;
  readonly agentsStoppedSince?: string | null;
}

// The desktop posts the credentials and startup config first thing; the Runner
// starts once they are here, or not at all if it is stopped before they arrive.
let deliverBootstrap: (bootstrap: RunnerWorkerBootstrap | null) => void = () => undefined;
const delivered = new Promise<RunnerWorkerBootstrap | null>((resolvePromise) => {
  deliverBootstrap = resolvePromise;
});

// Before the daemon's first connection there is nothing to recheck or wake.
let recheckEngines: () => void = () => undefined;
let notifySleeping: () => void = () => undefined;
let notifyAwake: () => void = () => undefined;
let wakeConnection: () => void = () => undefined;
const pendingMediaPorts: Array<{ readonly stream: number; readonly port: MediaMessagePort }> = [];
const closeMediaPort = (port: MediaMessagePort): void => {
  try {
    port.close?.();
  } catch {
    // Ignore ports that are already closed.
  }
};
const drainPendingMediaPorts = (): void => {
  for (const pending of pendingMediaPorts.splice(0)) {
    closeMediaPort(pending.port);
  }
};
let attachMediaStreamPort: (stream: number, port: MediaMessagePort) => void = (stream, port) => {
  if (shutdown.signal.aborted) {
    closeMediaPort(port);
    return;
  }
  pendingMediaPorts.push({ stream, port });
};
let sendExit: ((report: ExitReport) => void) | undefined;
parent.on("message", (event) => {
  if (event.data?.type === "runner.worker.exit-report") {
    const report = ExitReportSchema.safeParse(event.data.report);
    if (report.success) sendExit?.(report.data);
    return;
  }
  const value = event.data as { type?: unknown; restart?: unknown; stream?: unknown };
  if (value?.type === "runner.worker.media-port" && typeof value.stream === "number") {
    const port = event.ports?.[0] as MediaMessagePort | undefined;
    if (!port) return;
    if (shutdown.signal.aborted) {
      closeMediaPort(port);
      return;
    }
    attachMediaStreamPort(value.stream, port);
    return;
  }
  if (value?.type === "runner.worker.stop") {
    attachMediaStreamPort = (_stream, port) => {
      closeMediaPort(port);
    };
    shutdown.abort(new Error(value.restart === true ? "device-restarting" : "Runner stopping"));
    drainPendingMediaPorts();
    deliverBootstrap(null);
    return;
  }
  if (RunnerWorkerEnginesRecheckMessageSchema.safeParse(event.data).success) {
    recheckEngines();
    return;
  }
  if (RunnerWorkerWakeMessageSchema.safeParse(event.data).success) {
    wakeConnection();
    return;
  }
  const power = RunnerWorkerPowerMessageSchema.safeParse(event.data);
  if (power.success) {
    if (power.data.type === "runner.worker.power.sleeping") notifySleeping();
    else notifyAwake();
    return;
  }
  const secrets = RunnerWorkerSecretsMessageSchema.safeParse(event.data);
  if (secrets.success)
    deliverBootstrap({
      secrets: secrets.data.secrets,
      ...(secrets.data.browserExit ? { browserExit: true as const } : {}),
      ...(secrets.data.agentsStoppedSince !== undefined
        ? { agentsStoppedSince: secrets.data.agentsStoppedSince }
        : {}),
    });
});

let proof: RunnerShutdownProof | undefined;
void delivered
  .then(async (bootstrap) => {
    if (bootstrap === null) return;
    await runRunnerDaemon(process.env, shutdown.signal, {
      // This Runner is the Opensteer app's on this Mac: the Home names it a computer.
      app: "opensteer",
      ...(bootstrap.agentsStoppedSince !== undefined
        ? { agentsStoppedSince: bootstrap.agentsStoppedSince }
        : {}),
      control: (control) => {
        if (shutdown.signal.aborted) {
          drainPendingMediaPorts();
          return;
        }
        notifySleeping = control.notifySleeping;
        notifyAwake = control.notifyAwake;
        recheckEngines = control.recheckEngines;
        wakeConnection = control.wake;
        attachMediaStreamPort = control.attachMediaStreamPort;
        for (const pending of pendingMediaPorts.splice(0)) {
          attachMediaStreamPort(pending.stream, pending.port);
        }
      },
      onStarted: (control) => parent.postMessage({ type: "runner.worker.ready", control }),
      onShutdown: (result) => {
        proof = result;
      },
      onFinishingSignIn: () => {
        parent.postMessage({ type: "runner.worker.finishing-sign-in" });
      },
      onActivity: (runs) => {
        parent.postMessage({
          runs: runs.map(({ runId, threadId, startedAt, purpose, engine }) => ({
            runId,
            threadId,
            startedAt,
            purpose,
            engine,
          })),
          type: "runner.worker.activity",
        });
      },
      onConnected: ({ environmentId, runnerId }) => {
        parent.postMessage({ environmentId, runnerId, type: "runner.worker.connected" });
      },
      onDisconnected: () => {
        parent.postMessage({ type: "runner.worker.reconnecting" });
      },
      onRevoked: () => {
        parent.postMessage({ type: "runner.worker.revoked" });
      },
      onSignInRequired: () => {
        parent.postMessage({ type: "runner.worker.sign-in-required" });
      },
      onNotRecognized: () => {
        parent.postMessage({ type: "runner.worker.not-recognized" });
      },
      ...(bootstrap.browserExit
        ? {
            browserExit: {
              control: (control: ExitControl) =>
                parent.postMessage({ type: "runner.worker.exit-control", control }),
              listen: (send: typeof sendExit) => {
                sendExit = send;
                parent.postMessage({ type: "runner.worker.exit-ready", connected: !!send });
              },
            },
          }
        : {}),
      secrets: bootstrap.secrets,
    });
  })
  .then(() => {
    parent.postMessage({ type: "runner.worker.stopped", ...(proof ? { proof } : {}) });
  })
  .catch((error: unknown) => {
    parent.postMessage({
      message: safeMessage(error, safeMessageOptions),
      type: "runner.worker.failed",
    });
    process.exitCode = 1;
  })
  .finally(() => {
    drainPendingMediaPorts();
    attachMediaStreamPort = (_stream, port) => {
      closeMediaPort(port);
    };
  });

const safeMessageOptions = {
  fallback: "The local Runner failed.",
  secrets: networkCredentialSecrets(process.env),
  redactions: [
    { pattern: /Bearer\s+\S+/giu, replacement: "Bearer [redacted]" },
    { pattern: /os_secret_[A-Za-z0-9_-]+/gu, replacement: "os_secret_[redacted]" },
  ],
} as const;
