import type { ChildProcess, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import type { WebContents } from "electron";
import {
  DictationAvailabilitySchema,
  DictationEventSchema,
  type DictationEvent,
} from "@opensteer/protocol/dictation";
import { DictationService } from "./dictation-service.js";
import {
  LocalWhisperDictationClient,
  localWhisperLanguage,
  localWhisperTranscript,
  localWhisperWav,
  resolveLocalWhisper,
  type LocalWhisperFiles,
} from "./local-whisper-provider.js";

const session = "00000000-0000-4000-8000-000000000001";
const userData = "/home/ada/.config/Opensteer";
const whisper = path.posix.join(userData, "dictation", "whisper");
const cli = path.posix.join(whisper, "whisper-cli");
const models = path.posix.join(whisper, "models");
const model = path.posix.join(models, "ggml-base.en.bin");

function files(present: readonly string[], listed: Record<string, readonly string[]> = {}) {
  return {
    isFile: vi.fn(async (file: string) => present.includes(file)),
    list: vi.fn(async (directory: string) => listed[directory] ?? []),
  } satisfies LocalWhisperFiles;
}
const linuxReady = () =>
  files([cli, model, "/usr/bin/arecord"], { [models]: ["ggml-base.en.bin"] });

describe("finding a Windows or Linux computer's speech engine", () => {
  const env = { PATH: "/usr/local/bin:/usr/bin" };

  it("says what it lacks: the engine, then a model, then a recorder", async () => {
    const resolve = (present: LocalWhisperFiles) =>
      resolveLocalWhisper({ platform: "linux", env, userDataPath: userData, files: present });
    await expect(resolve(files([]))).resolves.toEqual({ kind: "unavailable", missing: "engine" });
    await expect(resolve(files([cli]))).resolves.toEqual({
      kind: "unavailable",
      missing: "model",
    });
    await expect(resolve(files([cli, model], { [models]: ["ggml-base.en.bin"] }))).resolves.toEqual(
      { kind: "unavailable", missing: "recorder" },
    );
    await expect(resolve(linuxReady())).resolves.toEqual({
      kind: "ready",
      engine: {
        cli,
        model,
        recorder: {
          command: "/usr/bin/arecord",
          args: ["-q", "-t", "raw", "-f", "S16_LE", "-r", "16000", "-c", "1"],
        },
      },
    });
  });

  it("prefers the paths the person named, PulseAudio's recorder, and the first ggml model", async () => {
    const named = { cli: "/opt/whisper/bin/whisper-cli", model: "/srv/models/ggml-large-v3.bin" };
    const found = await resolveLocalWhisper({
      platform: "linux",
      env: { ...env, OPENSTEER_WHISPER_CLI: named.cli, OPENSTEER_WHISPER_MODEL: named.model },
      userDataPath: userData,
      files: files([named.cli, named.model, cli, model, "/usr/bin/arecord", "/usr/bin/parec"]),
    });
    expect(found).toMatchObject({
      kind: "ready",
      engine: { cli: named.cli, model: named.model, recorder: { command: "/usr/bin/parec" } },
    });
    const installed = await resolveLocalWhisper({
      platform: "linux",
      env: { ...env, OPENSTEER_WHISPER_CLI: "relative/whisper-cli" },
      userDataPath: userData,
      files: files([cli, path.posix.join(models, "ggml-small.bin"), model, "/usr/bin/arecord"], {
        [models]: ["README.md", "ggml-small.bin", "ggml-base.en.bin"],
      }),
    });
    expect(installed).toMatchObject({ kind: "ready", engine: { cli, model } });
  });

  it("finds whisper-cli.exe and SoX on Windows", async () => {
    const windowsData = "C:\\Users\\Ada\\AppData\\Roaming\\Opensteer";
    const found = await resolveLocalWhisper({
      platform: "win32",
      env: {
        OPENSTEER_WHISPER_MODEL: "C:\\models\\ggml-base.bin",
        Path: "C:\\Windows\\System32;C:\\Program Files\\sox",
        PATHEXT: ".COM;.EXE",
      },
      userDataPath: windowsData,
      files: files([
        path.win32.join(windowsData, "dictation", "whisper", "whisper-cli.exe"),
        "C:\\models\\ggml-base.bin",
        "C:\\Program Files\\sox\\sox.exe",
      ]),
    });
    expect(found).toMatchObject({
      kind: "ready",
      engine: { recorder: { command: "C:\\Program Files\\sox\\sox.exe" } },
    });
  });
});

describe("what a local engine hears and says", () => {
  it("names an English-only model's language, and otherwise the person's own", () => {
    expect(localWhisperLanguage("/m/ggml-base.en.bin", "de-DE")).toEqual({
      locale: "en",
      languageName: "English",
    });
    expect(localWhisperLanguage("/m/ggml-small.en-q5_1.bin", "de-DE").locale).toBe("en");
    const german = localWhisperLanguage("/m/ggml-large-v3.bin", "de-DE");
    expect(german.locale).toBe("de-DE");
    expect(german.languageName.length).toBeGreaterThan(0);
    expect(localWhisperLanguage("/m/ggml-large-v3.bin", "not a locale").locale).toBe("en");
  });

  it("keeps only the words whisper-cli printed", () => {
    expect(
      localWhisperTranscript(" Hello there.\n[BLANK_AUDIO]\n (wind blowing) and you?\r\n"),
    ).toBe("Hello there. and you?");
    expect(localWhisperTranscript("[BLANK_AUDIO]\n")).toBe("");
  });

  it("wraps captured samples in a 16 kHz mono 16-bit WAV header", () => {
    const wav = localWhisperWav(Buffer.alloc(320));
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wav.readUInt32LE(4)).toBe(36 + 320);
    expect(wav.readUInt16LE(22)).toBe(1);
    expect(wav.readUInt32LE(24)).toBe(16_000);
    expect(wav.readUInt16LE(34)).toBe(16);
    expect(wav.readUInt32LE(40)).toBe(320);
    expect(wav.byteLength).toBe(364);
  });
});

class FakeProcess extends EventEmitter {
  readonly stdout = new PassThrough();
  exitCode: number | null = null;
  killed = false;

  kill(): boolean {
    this.killed = true;
    queueMicrotask(() => this.exit(null));
    return true;
  }

  exit(code: number | null): void {
    if (this.exitCode !== null) return;
    this.exitCode = code ?? 143;
    this.emit("exit", code, code === null ? "SIGTERM" : null);
  }
}

interface Scenario {
  readonly recorder?: "fails" | "missing";
  readonly whisper?: { readonly output?: string; readonly code?: number; readonly hang?: boolean };
}

function local(present: LocalWhisperFiles = linuxReady(), scenario: Scenario = {}) {
  const recorders: FakeProcess[] = [];
  const recognizers: { child: FakeProcess; args: readonly string[]; wav: Buffer | null }[] = [];
  const spawn = vi.fn((command: string, args: readonly string[], _options: SpawnOptions) => {
    const child = new FakeProcess();
    if (command === cli) {
      const wavPath = args[args.indexOf("-f") + 1]!;
      recognizers.push({
        child,
        args,
        wav: existsSync(wavPath) ? readFileSync(wavPath) : null,
      });
      if (!scenario.whisper?.hang)
        setImmediate(() => {
          child.stdout.write(scenario.whisper?.output ?? " Hello there.\n[BLANK_AUDIO]\n");
          child.exit(scenario.whisper?.code ?? 0);
        });
    } else {
      recorders.push(child);
      queueMicrotask(() => {
        if (scenario.recorder === "missing")
          child.emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }));
        else child.emit("spawn");
      });
    }
    return child as unknown as ChildProcess;
  });
  const client = new LocalWhisperDictationClient({
    platform: "linux",
    userDataPath: userData,
    locale: "en-US",
    env: { PATH: "/usr/bin" },
    files: present,
    spawn,
    levelIntervalMs: 0,
  });
  const events: DictationEvent[] = [];
  client.subscribe(
    (event) => events.push(DictationEventSchema.parse(event)),
    () => undefined,
  );
  return { client, events, spawn, recorders, recognizers };
}

const settled = () => new Promise((resolve) => setImmediate(resolve));

describe("dictating on a Windows or Linux computer", () => {
  it("is available only with an engine, a model and a recorder, and never blames a Mac's hardware", async () => {
    for (const present of [
      files([]),
      files([cli]),
      files([cli, model], { [models]: ["ggml-base.en.bin"] }),
    ]) {
      const { client } = local(present);
      await expect(client.call("availability")).resolves.toEqual({
        available: false,
        reason: "platform",
      });
    }
    const { client } = local();
    const availability = DictationAvailabilitySchema.parse(await client.call("availability"));
    expect(availability).toEqual({
      available: true,
      locale: "en",
      languageName: "English",
      model: "installed",
      microphone: "granted",
    });
  });

  it("listens, meters, and on stop recognizes what it heard, then removes the audio", async () => {
    const { client, events, recorders, recognizers } = local();
    await expect(client.call("start", session)).resolves.toBeNull();
    await settled();
    const samples = Buffer.alloc(3_200);
    samples.writeInt16LE(16_000, 0);
    recorders[0]!.stdout.write(samples);
    recorders[0]!.stdout.write(Buffer.alloc(3_201));
    await settled();
    await client.call("stop", session);
    expect(recorders[0]!.killed).toBe(true);
    await vi.waitFor(() => expect(events.at(-1)?.type).toBe("ended"));
    expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index + 1));
    expect(events[0]).toEqual({ type: "listening", session, seq: 1 });
    expect(events.filter((event) => event.type === "level").length).toBeGreaterThan(0);
    expect(events.slice(-2)).toEqual([
      {
        type: "text",
        session,
        seq: events.length - 1,
        finalized: ["Hello there."],
        volatile: [],
      },
      { type: "ended", session, seq: events.length, reason: "completed", error: null },
    ]);
    const { args, wav } = recognizers[0]!;
    expect(args.slice(0, 2)).toEqual(["-m", model]);
    expect(args.slice(4)).toEqual(["-l", "auto", "-nt", "-np"]);
    // Every whole sample heard, in a WAV the recognizer reads, gone once it was read.
    expect(wav?.readUInt32LE(40)).toBe(6_400);
    await vi.waitFor(() => expect(existsSync(path.dirname(args[3]!))).toBe(false));
  });

  it("ends a start it cannot begin with exactly one failure that says why", async () => {
    for (const [present, scenario, error] of [
      [files([]), {}, "model-unavailable"],
      [files([cli, model], { [models]: ["ggml-base.en.bin"] }), {}, "microphone-unavailable"],
      [linuxReady(), { recorder: "missing" }, "microphone-unavailable"],
    ] as const) {
      const { client, events } = local(present, scenario);
      await client.call("start", session);
      await settled();
      expect(events).toEqual([{ type: "ended", session, seq: 1, reason: "failed", error }]);
    }
  });

  it("fails when the microphone goes away, or recognition does", async () => {
    const lost = local();
    await lost.client.call("start", session);
    await settled();
    lost.recorders[0]!.exit(1);
    expect(lost.events.at(-1)).toMatchObject({
      type: "ended",
      reason: "failed",
      error: "microphone-unavailable",
    });

    const broken = local(linuxReady(), { whisper: { code: 1 } });
    await broken.client.call("start", session);
    await settled();
    broken.recorders[0]!.stdout.write(Buffer.alloc(640));
    await settled();
    await broken.client.call("stop", session);
    await vi.waitFor(() =>
      expect(broken.events.at(-1)).toMatchObject({
        type: "ended",
        reason: "failed",
        error: "recognition-failed",
      }),
    );
    expect(broken.events.some((event) => event.type === "text")).toBe(false);
  });

  it("cancels or is interrupted at once, discarding what it heard", async () => {
    const cancelled = local(linuxReady(), { whisper: { hang: true } });
    await cancelled.client.call("start", session);
    await settled();
    cancelled.recorders[0]!.stdout.write(Buffer.alloc(640));
    await settled();
    await cancelled.client.call("stop", session);
    await vi.waitFor(() => expect(cancelled.recognizers).toHaveLength(1));
    await cancelled.client.call("cancel", session);
    expect(cancelled.recognizers[0]!.child.killed).toBe(true);
    expect(cancelled.events.at(-1)).toMatchObject({
      type: "ended",
      reason: "cancelled",
      error: null,
    });
    await settled();
    expect(cancelled.events.filter((event) => event.type === "ended")).toHaveLength(1);

    const interrupted = local();
    await interrupted.client.call("start", session);
    await settled();
    await interrupted.client.call("interrupt");
    expect(interrupted.recorders[0]!.killed).toBe(true);
    expect(interrupted.events.at(-1)).toMatchObject({ type: "ended", reason: "interrupted" });
  });

  it("downloads nothing: a model is the person's to install", async () => {
    const { client, events, spawn } = local();
    await client.call("download", session);
    expect(events).toEqual([
      { type: "ended", session, seq: 1, reason: "failed", error: "model-unavailable" },
    ]);
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe("the dictation service on each platform", () => {
  function owner() {
    return Object.assign(new EventEmitter(), {
      send: vi.fn(),
      isDestroyed: () => false,
    }) as unknown as WebContents;
  }
  function apple() {
    return {
      call: vi.fn(async () => ({ available: false, reason: "language" })),
      close: vi.fn(),
      disconnect: vi.fn(),
      subscribe: () => () => undefined,
    };
  }

  it("asks a Windows or Linux computer's own engine, and never Apple's helper", async () => {
    for (const platform of ["linux", "win32"] as const) {
      const helper = apple();
      const { client } = local();
      const service = new DictationService({
        client: helper,
        local: client,
        platform,
        arch: "x64",
        osMajor: 6,
        openSettings: async () => undefined,
      });
      await expect(service.availability()).resolves.toMatchObject({ available: true });
      await service.command(owner(), "start", { session });
      await service.command(owner(), "cancel", { session });
      service.close();
      expect(helper.call).not.toHaveBeenCalled();
      expect(helper.close).toHaveBeenCalled();
    }
  });

  it("says a Windows or Linux computer without an engine, or in a trial, cannot dictate", async () => {
    const without = new DictationService({
      client: apple(),
      local: local(files([])).client,
      platform: "linux",
      arch: "x64",
      osMajor: 6,
      openSettings: async () => undefined,
    });
    await expect(without.availability()).resolves.toEqual({
      available: false,
      reason: "platform",
    });
    const trial = local();
    const call = vi.spyOn(trial.client, "call");
    const off = new DictationService({
      client: apple(),
      local: trial.client,
      enabled: false,
      platform: "win32",
      arch: "x64",
      osMajor: 10,
      openSettings: async () => undefined,
    });
    await expect(off.availability()).resolves.toEqual({ available: false, reason: "platform" });
    await expect(off.command(owner(), "start", { session })).rejects.toThrow("unavailable");
    expect(call).not.toHaveBeenCalled();
  });

  it("keeps a Mac on Apple's on-device speech even when given a local engine", async () => {
    const helper = apple();
    const { client } = local();
    const call = vi.spyOn(client, "call");
    const mac = new DictationService({
      client: helper,
      local: client,
      platform: "darwin",
      arch: "arm64",
      osMajor: 25,
      openSettings: async () => undefined,
    });
    await expect(mac.availability()).resolves.toEqual({ available: false, reason: "language" });
    expect(helper.call).toHaveBeenCalledWith("availability");
    const intel = new DictationService({
      client: apple(),
      local: client,
      platform: "darwin",
      arch: "x64",
      osMajor: 25,
      openSettings: async () => undefined,
    });
    await expect(intel.availability()).resolves.toEqual({ available: false, reason: "hardware" });
    expect(call).not.toHaveBeenCalled();
  });
});
