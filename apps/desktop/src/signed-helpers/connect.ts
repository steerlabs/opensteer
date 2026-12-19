import { unlink } from "node:fs/promises";
import type { Socket } from "node:net";
import { delay } from "@opensteer/shared/delay";
import {
  defaultSignedHelperRun,
  isSignedHelperSocketAbsent,
  openSignedHelperSocket,
  readBundleInfo,
  runSignedHelperPeerVerifier,
  signedHelperExecutablePath,
  signedHelperSignaturePolicy,
  verifySignedHelperSignature,
  withSignedHelperLifecycleLock,
  type InstalledSignedHelper,
  type SignedHelperDeadline,
  type SignedHelperIdentity,
  type SignedHelperProcess,
} from "./signed-helper.js";

/**
 * How long a launched helper may stay silent before it is launched again: one
 * that was quitting as `open` ran is only brought forward, then goes.
 */
const relaunchAfterMs = 3_000;

/**
 * Another Opensteer put a helper of another protocol in place after the caller
 * read which one is installed, so nothing was launched or connected.
 */
export class SignedHelperReplaced extends Error {
  readonly protocolVersion: number | null;
  constructor(identity: Pick<SignedHelperIdentity, "label">, protocolVersion: number | null) {
    super(`${identity.label} was replaced by another version`);
    this.name = "SignedHelperReplaced";
    this.protocolVersion = protocolVersion;
  }
}

export interface ConnectSignedHelperOptions {
  /** The helper sealed inside this app, whose `--verify-peer` checks the other end. */
  readonly bundledAppPath: string;
  /** Read between steps: true ends the attempt, because the app is quitting. */
  readonly cancelled: () => boolean;
  readonly deadline: SignedHelperDeadline;
  readonly identity: SignedHelperIdentity;
  /** What to launch when nothing is listening, or null to only find a running helper. */
  readonly installed: Pick<
    InstalledSignedHelper,
    "launchFreshInstance" | "path" | "protocolVersion"
  > | null;
  readonly lockPath: string;
  readonly run?: SignedHelperProcess;
  readonly socketPath: string;
  /** Null only for a development desktop, where an ad-hoc helper is allowed. */
  readonly teamId: string | null;
}

/**
 * One connection to a signed helper whose process this app has verified,
 * launching the installed helper when none is running. Null only when
 * `installed` is null and nothing listens.
 */
export async function connectSignedHelper(
  options: ConnectSignedHelperOptions,
): Promise<Socket | null> {
  const { bundledAppPath, cancelled, deadline, identity, installed, socketPath } = options;
  const run = options.run ?? defaultSignedHelperRun;
  const requireWanted = (): void => {
    if (cancelled()) throw new Error(`${identity.label} is closed`);
  };
  return await withSignedHelperLifecycleLock(
    { deadline, identity, lockPath: options.lockPath },
    async () => {
      if (installed) {
        await verifySignedHelperSignature(
          run,
          installed.path,
          identity,
          signedHelperSignaturePolicy(options.teamId),
        );
        // `installed` was read before this lock was held. A helper is only replaced under it, so
        // what is there now is what the socket will be.
        const current = await readBundleInfo(run, installed.path);
        const protocolVersion = current?.protocolVersion ?? null;
        if (protocolVersion !== installed.protocolVersion)
          throw new SignedHelperReplaced(identity, protocolVersion);
      }
      let launchedAt: number | null = null;
      let replaced = false;
      const launchFresh = async (path: string): Promise<void> => {
        // Whatever holds the socket is not a helper to talk to. The new
        // instance binds the path again.
        await unlink(socketPath).catch(() => undefined);
        await run("/usr/bin/open", ["-n", "-g", "-a", path]);
        launchedAt = Date.now();
        replaced = true;
      };
      if (installed?.launchFreshInstance) await launchFresh(installed.path);
      while (Date.now() < deadline.at) {
        requireWanted();
        const socket = await openSignedHelperSocket(socketPath, () => undefined).catch(
          (error: unknown) => {
            if (!isSignedHelperSocketAbsent(error)) throw error;
            return null;
          },
        );
        if (socket) {
          try {
            await runSignedHelperPeerVerifier(
              identity,
              signedHelperExecutablePath(identity, bundledAppPath),
              socket,
              Math.max(1, deadline.at - Date.now()),
            );
            requireWanted();
            return socket;
          } catch (error) {
            socket.destroy();
            if (!installed || replaced || cancelled()) throw error;
            await launchFresh(installed.path);
            continue;
          }
        }
        if (!installed) return null;
        if (launchedAt === null || Date.now() - launchedAt >= relaunchAfterMs) {
          await run("/usr/bin/open", ["-g", "-a", installed.path]);
          launchedAt = Date.now();
        }
        await delay(100);
      }
      throw new Error(`${identity.label} did not start`);
    },
  );
}
