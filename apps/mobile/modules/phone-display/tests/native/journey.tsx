import "../../../../src/runtime.js";
import { registerRootComponent } from "expo";
import * as SplashScreen from "expo-splash-screen";
import { useEffect, useRef, useState, type ComponentRef, type RefObject } from "react";
import { AppState, Dimensions, Platform, Text, View } from "react-native";
import { decodeDisplayFrame } from "../../../../src/computers/phone-display.js";
import {
  decoderFunctions,
  NativeDisplay,
  phoneDisplayBinary,
  type DisplayFrameMetadata,
  type NativeDecoder,
} from "../../../../src/computers/phone-display-native.js";

// A Metro entry for a Release build of the real app binary. The native module and
// frame hand-off are production code; only the coordinator that screenshots the
// simulator is a fixture.
void SplashScreen.hideAsync().catch(() => undefined);
const coordinator = `http://${Platform.OS === "android" ? "10.0.2.2" : "127.0.0.1"}:18766`;
type Color = readonly [number, number, number];
type Rect = { x: number; y: number; width: number; height: number };
type Probe = { x: number; y: number; color: Color; label: string };

async function post(path: string, body: unknown): Promise<unknown> {
  const response = await fetch(coordinator + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const result: unknown = await response.json();
  if (!response.ok) throw new Error(`${path} ${response.status} ${JSON.stringify(result)}`);
  return result;
}
const log = (type: string, details: unknown = {}) =>
  void post("/event", { type, details, at: Date.now() }).catch(() => undefined);
async function fixture(name: string): Promise<Uint8Array> {
  const response = await fetch(`${coordinator}/fixture/${name}`);
  if (!response.ok) throw new Error(`fixture ${name} ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}
/** Split synthetic Annex B fixtures at their access-unit delimiters. */
function accessUnits(bytes: Uint8Array): Uint8Array[] {
  const starts: number[] = [];
  for (let i = 0; i + 4 < bytes.length; i++) {
    const size =
      bytes[i] === 0 && bytes[i + 1] === 0
        ? bytes[i + 2] === 1
          ? 3
          : bytes[i + 2] === 0 && bytes[i + 3] === 1
            ? 4
            : 0
        : 0;
    if (!size) continue;
    if ((bytes[i + size]! & 31) === 9) starts.push(i);
    i += size - 1;
  }
  return starts.map((start, i) => bytes.subarray(start, starts[i + 1] ?? bytes.length));
}
/** The bytes behind a header in one buffer, as a display socket hands them over. */
function offsetBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const prefix = 7;
  const buffer = new ArrayBuffer(prefix + bytes.byteLength + 5);
  new Uint8Array(buffer).fill(0xee);
  new Uint8Array(buffer, prefix, bytes.byteLength).set(bytes);
  return new Uint8Array(buffer, prefix, bytes.byteLength);
}

/** Aspect-fit, centred: computed here independently of the native layout it checks. */
function fit(box: Rect, width: number, height: number): Rect {
  const scale = Math.min(box.width / width, box.height / height);
  return {
    x: box.x + (box.width - width * scale) / 2,
    y: box.y + (box.height - height * scale) / 2,
    width: width * scale,
    height: height * scale,
  };
}
const at = (rect: Rect, fx: number, fy: number) => ({
  x: rect.x + rect.width * fx,
  y: rect.y + rect.height * fy,
});
type Waiter<T> = { test: (value: T) => boolean; resolve: (value: T) => void };
function deferredStream<T>() {
  const seen: T[] = [];
  let waiters: Waiter<T>[] = [];
  return {
    seen,
    push(value: T) {
      seen.push(value);
      const ready = waiters.filter((waiter) => waiter.test(value));
      waiters = waiters.filter((waiter) => !ready.includes(waiter));
      for (const waiter of ready) waiter.resolve(value);
    },
    /** The next value passing `test`, or the latest one already seen if it passes. */
    next(test: (value: T) => boolean, what: string, ms = 4_000, current = false): Promise<T> {
      const latest = seen.at(-1);
      if (current && seen.length > 0 && test(latest as T)) return Promise.resolve(latest as T);
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`never happened within ${ms} ms: ${what}`)),
          ms,
        );
        waiters.push({
          test,
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
        });
      });
    },
  };
}

function Journey() {
  const [videoMounted, setVideoMounted] = useState(false);
  const [status, setStatus] = useState("starting");
  const videoBox = useRef<ComponentRef<typeof View>>(null);
  const decoder = useRef<NativeDecoder | null>(null);
  const ready = useRef(deferredStream<{ epoch: string; width: number; height: number }>()).current;
  const keyframes = useRef(deferredStream<string>()).current;
  useEffect(() => {
    const measure = (view: RefObject<ComponentRef<typeof View> | null>) =>
      new Promise<Rect>((resolve, reject) => {
        if (view.current === null) return reject(new Error("view not mounted"));
        view.current.measureInWindow((x, y, width, height) => resolve({ x, y, width, height }));
      });
    const check = async (
      step: string,
      probes: Probe[],
      options: { never?: boolean; ms?: number } = {},
    ) => {
      setStatus(step);
      const screen = Dimensions.get("screen");
      const window = Dimensions.get("window");
      await post("/check", {
        step,
        probes,
        screen: { width: screen.width, height: screen.height },
        window: { width: window.width, height: window.height },
        ...options,
      });
    };
    /** Another app takes over until `probes` leave the screen; resolves once this app is active again. */
    const background = async (step: string, probes: Probe[]) => {
      let left = false;
      let subscription: { remove(): void } | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const returned = new Promise<void>((resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`never happened within 20000 ms: ${step} returned to active`)),
          20_000,
        );
        subscription = AppState.addEventListener("change", (state) => {
          if (state !== "active") left = true;
          else if (left) resolve();
        });
      });
      try {
        const screen = Dimensions.get("screen");
        const window = Dimensions.get("window");
        await post("/background", {
          step,
          probes,
          screen: { width: screen.width, height: screen.height },
          window: { width: window.width, height: window.height },
        });
        await returned;
      } finally {
        clearTimeout(timer);
        subscription?.remove();
      }
    };
    const expect = async (step: string, condition: boolean, details: unknown = {}) => {
      await post("/assert", { step, passed: condition, details });
    };
    const video = async () => {
      setVideoMounted(true);
      await keyframes.next(() => true, "keyframe request when the display joins the window");
      // Called by the view's tag, as the app calls it: never with the view as an argument.
      const native = decoderFunctions(decoder.current);
      if (native === null) throw new Error("display decoder ref missing");
      const binary = phoneDisplayBinary();
      const [key, delta] = await Promise.all([
        fixture("lime-key-128x128.h264"),
        fixture("blue-delta-128x128.h264"),
      ]);
      const frame = (
        epoch: string,
        key: boolean,
        pts: number,
        replayed = false,
      ): DisplayFrameMetadata => ({ epoch, width: 128, height: 128, pts, key, replayed });
      const area = await measure(videoBox);
      const center = (color: Color, label: string): Probe[] => [
        { ...at(fit(area, 128, 128), 0.5, 0.5), color, label },
      ];
      const black: Color = [0, 0, 0];

      await native.reset("e1");
      await check("video-reset-black", center(black, "flushed"));
      const keyBytes = offsetBytes(key);
      await expect("video bytes start past the buffer start", keyBytes.byteOffset > 0);
      const readyE1 = ready.next((value) => value.epoch === "e1", "onReady for e1");
      await expect(
        "key frame accepted as bytes",
        await decodeDisplayFrame(native, binary, keyBytes, frame("e1", true, 0)),
      );
      const announced = await readyE1;
      await expect(
        "onReady names the source epoch and size",
        announced.epoch === "e1" && announced.width === 128 && announced.height === 128,
        announced,
      );
      await check("video-key", center([0, 255, 0], "lime key frame"));
      await expect(
        "delta accepted",
        await decodeDisplayFrame(native, binary, offsetBytes(delta), frame("e1", false, 500_000)),
      );
      await check("video-delta", center([0, 0, 255], "blue delta frame"));
      await expect(
        "stale epoch refused",
        !(await decodeDisplayFrame(native, binary, offsetBytes(key), frame("e0", true, 0))),
      );
      await expect(
        "one onReady per epoch",
        ready.seen.filter((value) => value.epoch === "e1").length === 1,
      );

      // Replay rebuilds the reference picture without showing it or announcing readiness.
      await native.reset("e2");
      await check("video-reset-clears", center(black, "flushed"));
      const readyCount = ready.seen.length;
      await expect(
        "replayed key accepted",
        await decodeDisplayFrame(
          native,
          binary,
          offsetBytes(key),
          frame("e2", true, 1_000_000, true),
        ),
      );
      await check("video-replay-not-shown", center([0, 255, 0], "replayed key frame"), {
        never: true,
        ms: 1_200,
      });
      await expect("no onReady for a replayed picture", ready.seen.length === readyCount);
      const readyE2 = ready.next((value) => value.epoch === "e2", "onReady for e2 after replay");
      await expect(
        "live delta after replay accepted",
        await decodeDisplayFrame(native, binary, offsetBytes(delta), frame("e2", false, 1_500_000)),
      );
      await readyE2;
      await check("video-live-after-replay", center([0, 0, 255], "blue delta after replay"));

      // Background resets the decoder; the old epoch is refused until JavaScript starts a new one.
      await background("video-left-foreground", center([0, 0, 255], "blue delta"));
      await expect(
        "old epoch refused after background",
        !(await decodeDisplayFrame(
          native,
          binary,
          offsetBytes(delta),
          frame("e2", false, 2_000_000),
        )),
      );
      await check("video-after-background", center(black, "cleared on background"));
      await native.reset("e3");
      const readyE3 = ready.next((value) => value.epoch === "e3", "onReady for e3");
      // The base64 path older JavaScript uses still decodes on this binary.
      await expect(
        "base64 key accepted",
        await decodeDisplayFrame(native, false, key, frame("e3", true, 3_000_000)),
      );
      await readyE3;
      await check("video-base64-key", center([0, 255, 0], "lime key via base64"));
      // Mac encoder geometry, reference loss, static refresh and generation changes.
      // A Mac that negotiated the video profile encodes Constrained High.
      for (const [name, width, height] of [
        ["mac", 1512, 982],
        ["mac-high", 1512, 982],
        ["resized", 1280, 800],
      ] as const) {
        const units = accessUnits(await fixture(`${name}.h264`));
        const epoch = `mac-${name}`;
        const metadata = (key: boolean, replayed = false): DisplayFrameMetadata => ({
          epoch,
          width,
          height,
          key,
          replayed,
          pts: key ? 0 : 500_000,
        });
        const pixels = (color: Color): Probe[] => [
          { ...at(fit(area, width, height), 0.5, 0.5), color, label: name },
        ];
        await native.reset(epoch);
        await expect(
          `${name} initial delta fenced`,
          !(await decodeDisplayFrame(native, binary, units[1]!, metadata(false))),
        );
        await expect(
          `${name} replay key admitted`,
          await decodeDisplayFrame(native, binary, units[0]!, metadata(true, true)),
        );
        await check(`${name}-replay-hidden`, pixels(black));
        await check(`${name}-replay-never-displayed`, pixels([0, 255, 0]), {
          never: true,
          ms: 800,
        });
        const first = ready.next((value) => value.epoch === epoch, `${name} onReady`);
        await expect(
          `${name} delta admitted`,
          await decodeDisplayFrame(native, binary, units[1]!, metadata(false)),
        );
        const size = await first;
        await expect(
          `${name} announces new geometry`,
          size.width === width && size.height === height,
          size,
        );
        await check(`${name}-delta`, pixels([0, 0, 255]));
        await expect(
          `${name} invalid sample dropped`,
          !(await decodeDisplayFrame(native, binary, new Uint8Array(), metadata(false))),
        );
        await expect(
          `${name} delta after drop fenced`,
          !(await decodeDisplayFrame(native, binary, units[1]!, metadata(false))),
        );
        await expect(
          `${name} key restores references`,
          await decodeDisplayFrame(native, binary, units[0]!, metadata(true)),
        );
        await check(`${name}-key`, pixels([0, 255, 0]));
        await expect(
          `${name} equal PTS refresh admitted`,
          await decodeDisplayFrame(native, binary, units[0]!, metadata(true)),
        );
        await check(`${name}-static-refresh`, pixels([0, 255, 0]));
        await background(`${name}-background`, pixels([0, 255, 0]));
        await check(`${name}-background-cleared`, pixels(black));
        await expect(
          `${name} return delta fenced`,
          !(await decodeDisplayFrame(native, binary, units[1]!, metadata(false))),
        );
        const returned = ready.next(
          (value) => value.epoch === epoch,
          `${name} ready after background`,
          6000,
        );
        await expect(
          `${name} return key admitted`,
          await decodeDisplayFrame(native, binary, units[0]!, metadata(true)),
        );
        await returned;
        await check(`${name}-returned`, pixels([0, 255, 0]));
      }
      const noisy = await fixture("noisy.h264");
      await expect("noisy key exceeds the former relay limit", noisy.byteLength > 1_048_576, {
        bytes: noisy.byteLength,
      });
      await native.reset("noisy");
      const noisyPixels: Probe[] = [
        { ...at(fit(area, 1920, 1248), 0.5, 0.5), color: [128, 128, 128], label: "decoded noise" },
      ];
      await check(
        "noisy-reset-black",
        noisyPixels.map((probe) => ({ ...probe, color: black })),
      );
      const noisyReady = ready.next((value) => value.epoch === "noisy", "noisy key rendered");
      await expect(
        "large noisy key admitted",
        await decodeDisplayFrame(native, binary, noisy, {
          epoch: "noisy",
          width: 1920,
          height: 1248,
          key: true,
          replayed: false,
          pts: 0,
        }),
      );
      const noisySize = await noisyReady;
      await expect(
        "noisy key rendered at source size",
        noisySize.width === 1920 && noisySize.height === 1248,
        noisySize,
      );
      await check("noisy-key", noisyPixels);
      setVideoMounted(false);
    };

    void (async () => {
      try {
        await post("/start", { platform: Platform.OS, version: Platform.Version });
        await video();
        setStatus("done");
        await post("/done", { failed: false });
      } catch (error) {
        const message =
          error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error);
        setStatus(`failed: ${message}`);
        await post("/done", { failed: true, message }).catch(() => undefined);
      }
    })();
    // The journey runs once per launch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <View
      style={{
        flex: 1,
        backgroundColor: "#000000",
        alignItems: "center",
        justifyContent: "center",
        gap: 24,
      }}
    >
      <View
        ref={videoBox}
        collapsable={false}
        style={{ width: 160, height: 160, backgroundColor: "#808080" }}
      >
        {videoMounted ? (
          <NativeDisplay
            ref={decoder}
            onReady={(event) => {
              log("ready", event.nativeEvent);
              ready.push(event.nativeEvent);
            }}
            onNeedsKeyframe={(event) => {
              log("needs-keyframe", event.nativeEvent);
              keyframes.push(event.nativeEvent.epoch);
            }}
            style={{ flex: 1 }}
          />
        ) : null}
      </View>
      <Text style={{ color: "#ffffff", position: "absolute", bottom: 40 }}>{status}</Text>
    </View>
  );
}

registerRootComponent(Journey);
