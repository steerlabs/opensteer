import { cp, mkdir, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import path from "node:path";
import {
  appleDataHelperMaxFrameBytes,
  appleDataHelperProtocolVersion,
  type ComputerUseDataGrants,
} from "@opensteer/protocol";
import {
  LengthPrefixedJsonReader,
  encodeLengthPrefixedJson,
} from "@opensteer/shared/lengthPrefixedJson";
import { nodeErrorCode } from "@opensteer/shared/nodeError";
import { setFileMode, setPrivateDirectoryMode } from "@opensteer/shared/privateFiles";
import { opensteerAppleTeamId } from "../signed-helpers/developer-id.js";
import { signedHelperProtocolVersionKey } from "../signed-helpers/metadata.js";
import type { SignedHelperProcess } from "../signed-helpers/signed-helper.js";
import {
  appleDataHelperAppName,
  appleDataHelperAppPath,
  appleDataHelperBundleId,
  appleDataHelperExecutableName,
  appleDataHelperRoot,
  appleDataHelperSocketPath,
} from "./paths.js";

type Answer =
  | { readonly error: { readonly code: string; readonly message: string } }
  | { readonly result: unknown }
  | "never answers"
  | "quits";

/**
 * `Opensteer Apple Data` as desktop main meets it: a bundle whose signature
 * `codesign` reports, an executable that answers the peer check, and the
 * helper's Unix socket. Only the macOS tools are stood in for; the client, the
 * installer, the lock, the peer check and the framing are the real ones.
 */
export async function fakeAppleDataHelper(
  home: string,
  options: { readonly installed?: boolean; readonly running?: boolean } = {},
) {
  const bundledAppPath = path.join(home, "bundle", appleDataHelperAppName);
  const installedAppPath = appleDataHelperAppPath(true, home);
  for (const app of options.installed === false
    ? [bundledAppPath]
    : [bundledAppPath, installedAppPath]) {
    const executable = path.join(app, "Contents", "MacOS", appleDataHelperExecutableName);
    await mkdir(path.dirname(executable), { recursive: true });
    await writeFile(path.join(app, "Contents", "Info.plist"), "{}");
    // The bundled copy's `--verify-peer` is the one desktop main runs.
    await writeFile(executable, "#!/bin/sh\nexit 0\n");
    await setFileMode(executable, 0o755);
  }
  if (options.installed !== false) await setPrivateDirectoryMode(appleDataHelperRoot(true, home));

  const state = {
    /** The data grants this Mac's person has allowed. */
    grants: {
      automation: "unknown",
      calendars: "requestable",
      contacts: "granted",
      "full-disk-access": "denied",
      reminders: "requestable",
    } as ComputerUseDataGrants,
    /** How the helper answers every other method. */
    answer: (_method: string, _params: Record<string, unknown>): Answer => ({ result: {} }),
    /** Whether it takes `helper.exit`, or stays for another app, or never answers. */
    exit: "exits" as "exits" | "stays" | "never answers",
    launchFails: false,
    protocolVersion: appleDataHelperProtocolVersion as number,
  };
  /** Every frame the helper read, in order, exactly as it arrived. */
  const frames: {
    readonly id: number;
    readonly method: string;
    readonly params: Record<string, unknown>;
    readonly timeoutMs?: number;
  }[] = [];
  /** Every program desktop main ran for the helper, in order. */
  const commands: string[] = [];
  const sockets = new Set<Socket>();
  let accepted = 0;
  const write = (socket: Socket, frame: unknown): void => {
    if (socket.writable)
      socket.write(encodeLengthPrefixedJson(frame, appleDataHelperMaxFrameBytes));
  };
  const server = createServer((socket) => {
    accepted += 1;
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    // A client that hangs up before its answer ends the connection, as it
    // would a real helper's; any other socket fault still fails the run.
    socket.on("error", (error) => {
      const code = nodeErrorCode(error);
      if (code !== "EPIPE" && code !== "ECONNRESET") throw error;
      socket.destroy();
    });
    const reader = new LengthPrefixedJsonReader(appleDataHelperMaxFrameBytes);
    socket.on("data", (chunk: Buffer) => {
      for (const read of reader.push(chunk)) {
        const frame = read as (typeof frames)[number];
        frames.push(frame);
        const { id, method, params } = frame;
        if (method === "data.status" || method === "data.request") {
          write(socket, { id, result: { grants: state.grants } });
          continue;
        }
        if (method === "helper.exit") {
          if (state.exit === "never answers") continue;
          write(socket, { id, result: { exiting: state.exit === "exits" } });
          if (state.exit === "exits") void stop();
          continue;
        }
        const answer = state.answer(method, params);
        if (answer === "never answers") continue;
        if (answer === "quits") socket.destroy();
        else write(socket, { id, ...answer });
      }
    });
  });
  const start = async (): Promise<void> => {
    if (server.listening) return;
    await new Promise<void>((resolve) =>
      server.listen(appleDataHelperSocketPath(true, home), resolve),
    );
  };
  const stop = async (): Promise<void> => {
    for (const socket of sockets) socket.end();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  const run: SignedHelperProcess = async (file, arguments_) => {
    commands.push(file);
    switch (file) {
      case "/usr/bin/plutil":
        return JSON.stringify({
          CFBundleVersion: "1",
          [signedHelperProtocolVersionKey]: state.protocolVersion,
        });
      case "/usr/bin/codesign":
        return arguments_[0] === "-dv"
          ? `Identifier=${appleDataHelperBundleId(true)}\nTeamIdentifier=${opensteerAppleTeamId}\nCDHash=abc123\n`
          : "";
      case "/usr/bin/ditto":
        await cp(arguments_[1]!, arguments_[2]!, { recursive: true });
        return "";
      case "/usr/bin/open":
        if (state.launchFails) throw new Error("LSOpenURLsWithRole() failed");
        await start();
        return "";
      default:
        throw new Error(`unexpected command ${file}`);
    }
  };
  if (options.running !== false) await start();
  return {
    /** Connections the helper has taken since it was made. */
    accepted: () => accepted,
    bundledAppPath,
    commands,
    /** Connections it holds open right now. */
    connections: () => sockets.size,
    frames,
    installedAppPath,
    methods: () => frames.map(({ method }) => method),
    /** The parameters of every request of one method, in order. */
    params: (method: string) =>
      frames.filter((frame) => frame.method === method).map(({ params }) => params),
    run,
    start,
    state,
    stop,
  };
}
