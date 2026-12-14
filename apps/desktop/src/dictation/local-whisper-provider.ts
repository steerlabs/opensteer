import { spawn as spawnProcess, type ChildProcess, type SpawnOptions } from "node:child_process";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DictationHelperMethod } from "@opensteer/protocol/dictation-helper";
import type {
  DictationAvailability,
  DictationError,
  DictationEvent,
  DictationEndReason,
} from "@opensteer/protocol/dictation";
import type { DictationHelperClient } from "./helper-client.js";

/**
 * Dictation on a Windows or Linux computer, recognized on that computer by
 * whisper.cpp: Apple's on-device speech is a Mac's alone, and nothing here is
 * used on one.
 *
 * Nothing is bundled or downloaded. A person who wants dictation installs
 * whisper.cpp's `whisper-cli` and a `ggml-*.bin` model, named by
 * `OPENSTEER_WHISPER_CLI` and `OPENSTEER_WHISPER_MODEL`, or placed under the
 * app's data directory (`dictation/whisper/whisper-cli[.exe]` and
 * `dictation/whisper/models/ggml-*.bin`). The microphone is read by the
 * computer's own recorder — `parec` or `arecord` on Linux, SoX on Windows — as
 * 16 kHz mono PCM; audio stays on the computer, in this process and one
 * private temporary file that is removed after recognition.
 *
 * It speaks the helper client's contract, so `DictationService` drives it the
 * way it drives Apple's helper: commands are acknowledged, and every outcome
 * of a session arrives as events numbered from 1, ending in exactly one
 * `ended`. Without an engine, a model or a recorder, availability says so as
 * `platform` — never a Mac's `os` or `hardware` — and the button stays hidden.
 */

/** What a Windows or Linux computer lacks for dictation, for logs and support. */
export type LocalWhisperMissing = "engine" | "model" | "recorder";

export interface LocalWhisperEngine {
  readonly cli: string;
  readonly model: string;
  readonly recorder: LocalWhisperRecorder;
}

/** A command that writes the microphone to stdout as signed 16-bit little-endian 16 kHz mono. */
export interface LocalWhisperRecorder {
  readonly command: string;
  readonly args: readonly string[];
}

export type LocalWhisperResolution =
  | { readonly kind: "ready"; readonly engine: LocalWhisperEngine }
  | { readonly kind: "unavailable"; readonly missing: LocalWhisperMissing };

export interface LocalWhisperFiles {
  readonly isFile: (file: string) => Promise<boolean>;
  readonly list: (directory: string) => Promise<readonly string[]>;
}

const nodeFiles: LocalWhisperFiles = {
  isFile: async (file) => {
    try {
      return (await stat(file)).isFile();
    } catch {
      return false;
    }
  },
  list: async (directory) => {
    try {
      return await readdir(directory);
    } catch {
      return [];
    }
  },
};

export const localWhisperSampleRate = 16_000;
/** Ten minutes of 16-bit mono audio; a longer capture fails rather than growing without bound. */
export const localWhisperMaxAudioBytes = localWhisperSampleRate * 2 * 600;

export function localWhisperDirectory(
  userDataPath: string,
  platform: "win32" | "linux" = process.platform === "win32" ? "win32" : "linux",
): string {
  return pathsFor(platform).join(userDataPath, "dictation", "whisper");
}

type PlatformPath = typeof path.posix;

function pathsFor(platform: "win32" | "linux"): PlatformPath {
  return platform === "win32" ? path.win32 : path.posix;
}

/** The recorders this OS has, in the order they are tried. */
export function localWhisperRecorders(
  platform: "win32" | "linux",
): readonly LocalWhisperRecorder[] {
  const rate = String(localWhisperSampleRate);
  if (platform === "win32")
    return [
      {
        command: "sox",
        args: [
          "-q",
          "-d",
          "-t",
          "raw",
          "-r",
          rate,
          "-c",
          "1",
          "-b",
          "16",
          "-e",
          "signed-integer",
          "-",
        ],
      },
    ];
  return [
    { command: "parec", args: ["--format=s16le", `--rate=${rate}`, "--channels=1", "--raw"] },
    { command: "arecord", args: ["-q", "-t", "raw", "-f", "S16_LE", "-r", rate, "-c", "1"] },
  ];
}

/**
 * The engine this computer has for dictation, or what it lacks. Explicit
 * paths win; then the app's data directory. A recorder is looked up on PATH.
 */
export async function resolveLocalWhisper(options: {
  readonly platform: "win32" | "linux";
  readonly env: NodeJS.ProcessEnv;
  readonly userDataPath: string;
  readonly files?: LocalWhisperFiles;
}): Promise<LocalWhisperResolution> {
  const files = options.files ?? nodeFiles;
  const paths = pathsFor(options.platform);
  const directory = localWhisperDirectory(options.userDataPath, options.platform);
  const executable = options.platform === "win32" ? "whisper-cli.exe" : "whisper-cli";
  const cli = await firstFile(files, paths, [
    options.env.OPENSTEER_WHISPER_CLI?.trim(),
    paths.join(directory, executable),
  ]);
  if (cli === undefined) return { kind: "unavailable", missing: "engine" };
  const modelDirectory = paths.join(directory, "models");
  const installed = (await files.list(modelDirectory))
    .filter((name) => /^ggml-.+\.bin$/u.test(name))
    .sort()
    .map((name) => paths.join(modelDirectory, name));
  const model = await firstFile(files, paths, [
    options.env.OPENSTEER_WHISPER_MODEL?.trim(),
    ...installed,
  ]);
  if (model === undefined) return { kind: "unavailable", missing: "model" };
  for (const recorder of localWhisperRecorders(options.platform)) {
    const command = await onPath(recorder.command, options, files);
    if (command !== undefined)
      return { kind: "ready", engine: { cli, model, recorder: { ...recorder, command } } };
  }
  return { kind: "unavailable", missing: "recorder" };
}

async function firstFile(
  files: LocalWhisperFiles,
  paths: PlatformPath,
  candidates: readonly (string | undefined)[],
): Promise<string | undefined> {
  for (const candidate of candidates)
    if (candidate && paths.isAbsolute(candidate) && (await files.isFile(candidate)))
      return candidate;
  return undefined;
}

async function onPath(
  command: string,
  options: { readonly platform: "win32" | "linux"; readonly env: NodeJS.ProcessEnv },
  files: LocalWhisperFiles,
): Promise<string | undefined> {
  const paths = pathsFor(options.platform);
  const search = (options.env.PATH ?? options.env.Path ?? "").split(paths.delimiter);
  const extensions =
    options.platform === "win32"
      ? (options.env.PATHEXT ?? ".EXE;.COM").split(";").filter(Boolean)
      : [""];
  for (const directory of search) {
    if (!directory || !paths.isAbsolute(directory)) continue;
    for (const extension of extensions) {
      const candidate = paths.join(directory, `${command}${extension.toLowerCase()}`);
      if (await files.isFile(candidate)) return candidate;
    }
  }
  return undefined;
}

/** The language a model recognizes: English for an `.en` model, else the person's own. */
export function localWhisperLanguage(
  model: string,
  locale: string,
): { readonly locale: string; readonly languageName: string } {
  if (/\.en(?:[-.]|$)/u.test(path.basename(model, ".bin")))
    return { locale: "en", languageName: "English" };
  const tag = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8}){0,3}$/u.test(locale) ? locale : "en";
  let languageName = tag;
  try {
    languageName = new Intl.DisplayNames([tag], { type: "language" }).of(tag.split("-")[0]!) ?? tag;
  } catch {
    // An unknown tag keeps its own spelling.
  }
  return { locale: tag.slice(0, 35), languageName: languageName.slice(0, 100) || tag };
}

/** The words whisper-cli printed, without its non-speech annotations. */
export function localWhisperTranscript(output: string): string {
  return output
    .split(/\r?\n/u)
    .map((line) =>
      line
        .replace(/\[[^\]]*\]|\([^)]*\)/gu, " ")
        .replace(/\s+/gu, " ")
        .trim(),
    )
    .filter(Boolean)
    .join(" ")
    .slice(0, 50_000);
}

/** A 16 kHz mono 16-bit PCM WAV file around raw samples. */
export function localWhisperWav(pcm: Buffer): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.byteLength, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(localWhisperSampleRate, 24);
  header.writeUInt32LE(localWhisperSampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.byteLength, 40);
  return Buffer.concat([header, pcm]);
}

/** The loudness of a chunk of samples, 0 to 1, as the composer's meter shows it. */
export function localWhisperLevel(pcm: Buffer): number {
  const samples = Math.floor(pcm.byteLength / 2);
  if (samples === 0) return 0;
  let sum = 0;
  for (let index = 0; index < samples; index += 1) {
    const value = pcm.readInt16LE(index * 2) / 32_768;
    sum += value * value;
  }
  return Math.min(1, Math.sqrt(Math.sqrt(sum / samples)));
}

type Spawn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

export interface LocalWhisperDictationOptions {
  readonly platform: "win32" | "linux";
  readonly userDataPath: string;
  /** The person's locale, for a multilingual model's language name. */
  readonly locale: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly files?: LocalWhisperFiles;
  readonly spawn?: Spawn;
  /** How long recognition may take, by how long the audio was. */
  readonly recognitionTimeoutMs?: (audioMs: number) => number;
  readonly levelIntervalMs?: number;
  readonly now?: () => number;
  readonly log?: (event: string, fields?: Readonly<Record<string, string>>) => void;
}

interface Capture {
  readonly session: string;
  readonly engine: LocalWhisperEngine;
  seq: number;
  readonly recorder: ChildProcess;
  readonly chunks: Buffer[];
  bytes: number;
  lastLevelAt: number;
  phase: "listening" | "recognizing" | "ended";
  recognizer: ChildProcess | undefined;
  scratch: string | undefined;
}

/** Apple-free dictation for `DictationService` on a Windows or Linux computer. */
export class LocalWhisperDictationClient implements DictationHelperClient {
  readonly #options: LocalWhisperDictationOptions;
  readonly #listeners = new Set<{
    readonly event: (value: DictationEvent) => void;
    readonly lost: () => void;
  }>();
  #capture: Capture | null = null;
  #closed = false;
  #reported: string | undefined;

  constructor(options: LocalWhisperDictationOptions) {
    this.#options = options;
  }

  subscribe(event: (value: DictationEvent) => void, lost: () => void): () => void {
    const listener = { event, lost };
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Stops whatever is running, silently: the caller has already ended the session. */
  disconnect(): void {
    this.#discard();
  }

  close(): void {
    this.#closed = true;
    this.#discard();
  }

  async call(method: DictationHelperMethod, session?: string): Promise<unknown> {
    if (this.#closed) throw new Error("Dictation is closed");
    switch (method) {
      case "availability":
        return await this.#availability();
      case "start":
        await this.#start(required(session));
        return null;
      case "download":
        // Nothing is downloaded: a model is installed by the person, and availability says
        // `installed` only once one is.
        this.#emitEnded(required(session), 1, "failed", "model-unavailable");
        return null;
      case "stop":
        this.#stop(required(session));
        return null;
      case "cancel":
        this.#end(required(session), "cancelled", null);
        return null;
      case "interrupt":
        if (this.#capture) this.#end(this.#capture.session, "interrupted", null);
        return null;
      default:
        throw new Error(`Unknown dictation method ${String(method)}`);
    }
  }

  async #availability(): Promise<DictationAvailability> {
    const resolution = await this.#resolve();
    if (resolution.kind === "unavailable") return { available: false, reason: "platform" };
    return {
      available: true,
      ...localWhisperLanguage(resolution.engine.model, this.#options.locale),
      model: "installed",
      // A desktop app's microphone is the computer's own; a refusal surfaces when capture
      // starts, as `permission-denied` or `microphone-unavailable`.
      microphone: "granted",
    };
  }

  async #resolve(): Promise<LocalWhisperResolution> {
    const resolution = await resolveLocalWhisper({
      platform: this.#options.platform,
      env: this.#options.env ?? process.env,
      userDataPath: this.#options.userDataPath,
      ...(this.#options.files ? { files: this.#options.files } : {}),
    });
    const state = resolution.kind === "ready" ? "ready" : resolution.missing;
    if (state !== this.#reported) {
      this.#reported = state;
      this.#options.log?.("desktop.dictation.local-engine", { state });
    }
    return resolution;
  }

  async #start(session: string): Promise<void> {
    if (this.#capture) {
      this.#emitEnded(session, 1, "failed", "busy");
      return;
    }
    const resolution = await this.#resolve();
    if (resolution.kind === "unavailable") {
      this.#emitEnded(
        session,
        1,
        "failed",
        resolution.missing === "recorder" ? "microphone-unavailable" : "model-unavailable",
      );
      return;
    }
    if (this.#capture || this.#closed) {
      this.#emitEnded(session, 1, "failed", this.#closed ? "service-unavailable" : "busy");
      return;
    }
    const { engine } = resolution;
    let recorder: ChildProcess;
    try {
      recorder = (this.#options.spawn ?? spawnProcess)(
        engine.recorder.command,
        engine.recorder.args,
        { shell: false, stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
      );
    } catch {
      this.#emitEnded(session, 1, "failed", "microphone-unavailable");
      return;
    }
    const capture: Capture = {
      session,
      engine,
      seq: 0,
      recorder,
      chunks: [],
      bytes: 0,
      lastLevelAt: 0,
      phase: "listening",
      recognizer: undefined,
      scratch: undefined,
    };
    this.#capture = capture;
    recorder.once("error", () => this.#end(session, "failed", "microphone-unavailable"));
    recorder.once("spawn", () => {
      if (this.#capture === capture && capture.phase === "listening")
        this.#emit(capture, { type: "listening" });
    });
    recorder.stdout?.on("data", (chunk: Buffer) => this.#heard(capture, chunk));
    recorder.once("exit", () => {
      // A recorder that stops on its own while listening lost the microphone.
      if (this.#capture === capture && capture.phase === "listening")
        this.#end(session, "failed", "microphone-unavailable");
    });
  }

  #heard(capture: Capture, chunk: Buffer): void {
    if (this.#capture !== capture || capture.phase !== "listening") return;
    capture.bytes += chunk.byteLength;
    if (capture.bytes > localWhisperMaxAudioBytes) {
      this.#end(capture.session, "failed", "recognition-failed");
      return;
    }
    capture.chunks.push(chunk);
    const now = (this.#options.now ?? Date.now)();
    if (capture.seq >= 1 && now - capture.lastLevelAt >= (this.#options.levelIntervalMs ?? 100)) {
      capture.lastLevelAt = now;
      this.#emit(capture, { type: "level", level: localWhisperLevel(chunk) });
    }
  }

  #stop(session: string): void {
    const capture = this.#capture;
    if (!capture || capture.session !== session || capture.phase !== "listening") return;
    capture.phase = "recognizing";
    capture.recorder.kill();
    void this.#recognize(capture).catch(() => this.#end(session, "failed", "recognition-failed"));
  }

  async #recognize(capture: Capture): Promise<void> {
    // An even number of bytes: a recorder stopped mid-sample leaves half of one.
    const pcm = Buffer.concat(capture.chunks);
    const audio = pcm.subarray(0, pcm.byteLength - (pcm.byteLength % 2));
    if (audio.byteLength === 0) {
      this.#end(capture.session, "completed", null);
      return;
    }
    capture.scratch = await mkdtemp(path.join(tmpdir(), "opensteer-dictation-"));
    if (this.#capture !== capture) return await this.#cleanUp(capture);
    const wav = path.join(capture.scratch, "speech.wav");
    await writeFile(wav, localWhisperWav(audio), { mode: 0o600 });
    if (this.#capture !== capture) return await this.#cleanUp(capture);
    const audioMs = (audio.byteLength / 2 / localWhisperSampleRate) * 1_000;
    const output = await this.#runWhisper(capture, wav, audioMs);
    if (this.#capture !== capture) return;
    const text = localWhisperTranscript(output);
    if (text) this.#emit(capture, { type: "text", finalized: [text], volatile: [] });
    this.#end(capture.session, "completed", null);
  }

  async #runWhisper(capture: Capture, wav: string, audioMs: number): Promise<string> {
    const recognizer = (this.#options.spawn ?? spawnProcess)(
      capture.engine.cli,
      ["-m", capture.engine.model, "-f", wav, "-l", "auto", "-nt", "-np"],
      { shell: false, stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
    );
    capture.recognizer = recognizer;
    const timeoutMs =
      this.#options.recognitionTimeoutMs?.(audioMs) ?? Math.max(60_000, audioMs * 3);
    return await new Promise<string>((resolve, reject) => {
      let output = "";
      recognizer.stdout?.setEncoding?.("utf8");
      recognizer.stdout?.on("data", (chunk: string | Buffer) => {
        output += chunk.toString();
        if (output.length > 1_000_000) recognizer.kill();
      });
      const timer = setTimeout(() => recognizer.kill(), timeoutMs);
      timer.unref?.();
      recognizer.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      recognizer.once("exit", (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(output);
        else reject(new Error(`whisper-cli exited ${String(code)}`));
      });
    });
  }

  /** Ends the session now, once, with its final event; stops and removes whatever it ran. */
  #end(session: string, reason: DictationEndReason, error: DictationError | null): void {
    const capture = this.#capture;
    if (!capture || capture.session !== session || capture.phase === "ended") return;
    capture.phase = "ended";
    this.#capture = null;
    this.#halt(capture);
    this.#emit(capture, { type: "ended", reason, error });
  }

  #discard(): void {
    const capture = this.#capture;
    if (!capture) return;
    capture.phase = "ended";
    this.#capture = null;
    this.#halt(capture);
  }

  #halt(capture: Capture): void {
    if (capture.recorder.exitCode === null && !capture.recorder.killed) capture.recorder.kill();
    if (capture.recognizer && capture.recognizer.exitCode === null && !capture.recognizer.killed)
      capture.recognizer.kill();
    void this.#cleanUp(capture);
  }

  async #cleanUp(capture: Capture): Promise<void> {
    const scratch = capture.scratch;
    capture.scratch = undefined;
    if (scratch) await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  }

  #emit(capture: Capture, event: DistributiveOmit<DictationEvent, "session" | "seq">): void {
    capture.seq += 1;
    this.#deliver({ ...event, session: capture.session, seq: capture.seq } as DictationEvent);
  }

  #emitEnded(
    session: string,
    seq: number,
    reason: DictationEndReason,
    error: DictationError | null,
  ): void {
    this.#deliver({ type: "ended", session, seq, reason, error } as DictationEvent);
  }

  #deliver(event: DictationEvent): void {
    for (const listener of this.#listeners) listener.event(event);
  }
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

function required(session: string | undefined): string {
  if (session === undefined) throw new Error("A dictation command names its session");
  return session;
}
