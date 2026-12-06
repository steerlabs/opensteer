import {
  BrowserRuntime,
  type BrowserAttachment,
  browserMemoryBudgetBytes,
  BrowserRuntimeServer,
  defaultAttachTicketReplayLedgerPath,
  Ed25519AttachTicketVerifier,
  sessionFilesRoot,
  type BrowserLoginAuthority,
  type NativePresentationSource,
} from "@opensteer/browser-runtime-core";
import { encodeControlRecord, MediaRecordType, peekMediaRecord } from "@opensteer/media";
import { securePrivateDirectory } from "@opensteer/shared/atomicPrivateFile";
import { randomBytes } from "node:crypto";
import { realpath } from "node:fs/promises";
import path from "node:path";
import type { AgentBrowserGate } from "../browser/agent-browser-gate.js";
import { BrowserAttachKeyRegistry } from "../browser/browser-attach-key-registry.js";
import type {
  MediaPortAttachSink,
  TabCaptureService,
} from "../browser/capture/tab-capture-service.js";
import { ElectronBrowserLauncher } from "../browser/electron-browser-launcher.js";
import { profileFailureDiagnostic } from "../browser/profile-failure-diagnostic.js";
import type { DesktopDownloads } from "../downloads/desktop-downloads.js";
import type { PersonalLocalBrowserHandle } from "./personal-local-runtime.js";
import { BoundedPersonalLog, RotatingPersonalLog } from "./personal-process-port.js";

export interface LocalBrowserRuntimeOptions {
  readonly downloads: Pick<DesktopDownloads, "accept"> & Partial<Pick<DesktopDownloads, "active">>;
  readonly registerPresentationSource?: (source: NativePresentationSource) => () => void;
  /** Absolute path of the bundled `browser-page-preload.cjs`. */
  readonly pagePolicyPreloadPath: string;
  readonly profileRoot: string;
  readonly runtimeId: string;
  /** The file this runtime alone writes its session-start diagnostics to. */
  readonly logPath?: string;
  /**
   * Saved-password sign-ins through Opensteer Passwords. Only the Personal
   * Deployment's browser has it: its Runner is this Mac's own, and that is
   * the only path to it the Host can attribute to this Mac today.
   */
  readonly loginAuthority?: BrowserLoginAuthority;
  /** Activity tracking for the menu bar. */
  readonly agentGate?: AgentBrowserGate;
  readonly tabCapture?: TabCaptureService;
  /** Direct MessagePort sink piping Encoder Web Workers straight into the Runner utilityProcess. */
  readonly mediaPortSink?: MediaPortAttachSink;
}

class GatedBrowserRuntime extends BrowserRuntime {
  readonly #gate: AgentBrowserGate;

  constructor(options: ConstructorParameters<typeof BrowserRuntime>[0], gate: AgentBrowserGate) {
    super(options);
    this.#gate = gate;
  }

  override attach(
    ...[ticket, sink, options = {}]: Parameters<BrowserRuntime["attach"]>
  ): Promise<BrowserAttachment> {
    return this.#gate.attach(ticket, () => super.attach(ticket, sink, options));
  }

  override attachStandardCdp(
    ...[ticket, overload, signal]: Parameters<BrowserRuntime["attachStandardCdp"]>
  ): ReturnType<BrowserRuntime["attachStandardCdp"]> {
    return this.#gate.attachStandard(() => super.attachStandardCdp(ticket, overload, signal));
  }
}

/**
 * Starts this computer's Chromium and the loopback bridge a Runner reaches it
 * through.
 *
 * The bridge token is minted here and handed only to the Runner process that
 * relays for it, so nothing else on the machine can drive this browser — and
 * the browser itself never learns a Host credential. Attach keys arrive over
 * the bridge from the Host, through the Runner, and are what this runtime
 * verifies attach tickets against.
 */
export async function startLocalBrowserRuntime(
  options: LocalBrowserRuntimeOptions,
): Promise<PersonalLocalBrowserHandle> {
  assertAbsolutePath(options.profileRoot, "Browser profile root");
  await securePrivateDirectory(options.profileRoot);
  // Chromium's macOS sandbox grants paths literally; symlink aliases such as
  // /var can leave the Network Service unable to write an otherwise valid store.
  const profileRoot = await realpath(options.profileRoot);
  const bridgeToken = randomBytes(32).toString("base64url");
  const attachKeys = new BrowserAttachKeyRegistry(new Map());
  const ticketVerifier = await Ed25519AttachTicketVerifier.create({
    replayLedgerPath: defaultAttachTicketReplayLedgerPath(profileRoot),
    resolvePublicKey: (keyId) => attachKeys.resolve(keyId),
  });
  // Bridge Encoder Worker MessagePorts either directly to the exact Runner utilityProcess
  // (Team deployments via `options.mediaPortSink`) or exclusively to this runtime's own
  // token-authenticated loopback `/v1/media` transport (Personal deployment).
  let runtimeRef: BrowserRuntime | null = null;
  const activeMediaPorts = new Map<number, () => void>();
  const closeAllMediaPorts = () => {
    const disposers = Array.from(activeMediaPorts.values());
    activeMediaPorts.clear();
    for (const dispose of disposers) dispose();
  };
  const effectiveMediaPortSink: MediaPortAttachSink = {
    attachMediaStreamPort: (stream, port) => {
      if (options.mediaPortSink) {
        return options.mediaPortSink.attachMediaStreamPort(stream, port);
      }
      const rt = runtimeRef;
      if (!rt) return false;
      activeMediaPorts.get(stream)?.();
      const transport = rt.mediaTransport;
      let closed = false;
      const unregister = transport.registerControl?.(stream, (record) => {
        if (closed) return;
        const exact = new Uint8Array(record.byteLength);
        exact.set(record);
        try {
          port.postMessage(exact);
        } catch {
          cleanup();
        }
      });
      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (activeMediaPorts.get(stream) === cleanup) {
          activeMediaPorts.delete(stream);
        }
        unregister?.();
        try {
          port.postMessage(
            encodeControlRecord({
              type: MediaRecordType.CLOSE,
              stream,
              body: { reason: "uplink-closed" },
            }),
          );
        } catch {
          // Port already closed.
        }
        try {
          port.close();
        } catch {
          // Port already closed.
        }
      };
      activeMediaPorts.set(stream, cleanup);
      port.on("message", (event) => {
        if (closed) return;
        const data = event.data;
        const raw =
          data instanceof Uint8Array
            ? data
            : data instanceof ArrayBuffer
              ? new Uint8Array(data)
              : ArrayBuffer.isView(data)
                ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
                : null;
        if (!raw) return;
        try {
          if (peekMediaRecord(raw).stream !== stream) return;
        } catch {
          return;
        }
        transport.sendRecord(raw);
      });
      port.on("close", cleanup);
      port.start();
      return true;
    },
  };
  const log = options.logPath ? new RotatingPersonalLog(options.logPath) : null;
  const diagnostics = new BoundedPersonalLog(16 * 1_024, [], (line) => log?.append("stderr", line));
  let closeLauncher: (() => void) | undefined;
  let browserServer: BrowserRuntimeServer | undefined;
  const closeResources = () => {
    try {
      closeLauncher?.();
    } finally {
      log?.close();
    }
  };
  try {
    const mediaCapture = options.tabCapture?.lease({
      owner: options.runtimeId,
      portSink: effectiveMediaPortSink,
      onDiagnostic: (diagnostic) => diagnostics.append(`${JSON.stringify(diagnostic)}\n`),
    });
    closeLauncher = () => mediaCapture?.release();
    const launcher = new ElectronBrowserLauncher({
      downloads: options.downloads,
      localProfileRoot: profileRoot,
      pagePolicyPreloadPath: options.pagePolicyPreloadPath,
      ...(mediaCapture ? { mediaCapture } : {}),
      onPageCleanupFailure: () =>
        diagnostics.append('{"event":"browser.page.cdp-cleanup.failed"}\n'),
      // A reason code only: never the frame, the script or what the agent was told.
      onProfileRefused: (reason) =>
        diagnostics.append(`${JSON.stringify({ event: "browser.cdp.profile-refused", reason })}\n`),
      onLocalProfileDiagnostic: (diagnostic) =>
        diagnostics.append(`${JSON.stringify(diagnostic)}\n`),
    });
    closeLauncher = () => launcher.close();
    await launcher.prepare();
    const runtimeOptions: ConstructorParameters<typeof BrowserRuntime>[0] = {
      memoryBudgetBytes: browserMemoryBudgetBytes(process.env.OPENSTEER_BROWSER_MEMORY_BUDGET_MB),
      onSleepPass: (counts) =>
        diagnostics.append(`${JSON.stringify({ event: "browser.sleep.pass", ...counts })}\n`),
      onPageDiagnostic: (diagnostic) => diagnostics.append(`${JSON.stringify(diagnostic)}\n`),
      onStreamDiagnostic: (diagnostic) => diagnostics.append(`${JSON.stringify(diagnostic)}\n`),
      onOpenTiming: (timing) =>
        diagnostics.append(
          `${JSON.stringify({ event: "browser.session.open.timing", ...timing })}\n`,
        ),
      onHostCleanupFailure: ({ kind, stage, error }) =>
        diagnostics.append(
          `${JSON.stringify({ event: "browser.host.cleanup.failed", kind, stage, error: profileFailureDiagnostic(error) })}\n`,
        ),
      onStartFailure: ({ correlationId, stage, error }) =>
        diagnostics.append(
          `${JSON.stringify({ event: "browser.session.start.failed", correlationId, stage, error: profileFailureDiagnostic(error) })}\n`,
        ),
      launcher,
      // Native data and its exclusive root ownership outlive enrollment slots.
      ...(launcher.nativeProfilesAvailable ? { localProfiles: { root: profileRoot } } : {}),
      runtimeId: options.runtimeId,
      sessionFilesRoot: sessionFilesRoot(profileRoot),
      ...(options.loginAuthority ? { loginAuthority: options.loginAuthority } : {}),
      ticketVerifier: options.agentGate
        ? options.agentGate.verifier(ticketVerifier)
        : ticketVerifier,
    };
    const runtime = options.agentGate
      ? new GatedBrowserRuntime(runtimeOptions, options.agentGate)
      : new BrowserRuntime(runtimeOptions);
    runtimeRef = runtime;
    const server = new BrowserRuntimeServer({
      host: "127.0.0.1",
      port: 0,
      relayBridge: {
        token: bridgeToken,
        updateAttachKeys: (keys) => attachKeys.replaceRelayKeys(keys),
      },
      runtime,
    });
    browserServer = server;
    const address = await server.start();
    const unregisterPresentation = options.registerPresentationSource?.(runtime);
    return {
      bridgeToken,
      prepareRunnerRestart: () => server.prepareRunnerRestart(),
      drainRunnerAttachments: () => server.drainRunnerAttachments(),
      runtimeId: options.runtimeId,
      signIn: options.loginAuthority !== undefined,
      personFill: !!(
        options.loginAuthority?.personFillAccounts && options.loginAuthority.personFill
      ),
      stop: async (signal) => {
        const cancel = () => launcher.close();
        try {
          unregisterPresentation?.();
          closeAllMediaPorts();
          signal?.addEventListener("abort", cancel, { once: true });
          if (signal?.aborted) cancel();
          await server.close();
        } finally {
          signal?.removeEventListener("abort", cancel);
          closeResources();
        }
      },
      url: new URL(`http://${address.host}:${address.port}/`),
    };
  } catch (error) {
    try {
      closeAllMediaPorts();
      await (browserServer?.close() ?? runtimeRef?.shutdown())?.catch(() => undefined);
    } finally {
      closeResources();
    }
    throw error;
  }
}

function assertAbsolutePath(value: string, label: string): void {
  if (!path.isAbsolute(value) || path.resolve(value) !== value) {
    throw new TypeError(`${label} must be an absolute normalized path.`);
  }
}
