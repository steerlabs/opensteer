import { windowInForeground } from "../../ui-utils.js";
import { Refusal } from "../use-action.js";
import type { EditingClipboardPayloadItem } from "@opensteer/client/editing";

export interface ClipboardArm {
  readonly done: Promise<boolean>;
  resolve(items: readonly EditingClipboardPayloadItem[]): void;
  reject(): void;
}
export type NativeViewerClipboardWrite = (
  items: readonly EditingClipboardPayloadItem[],
) => Promise<void>;
/**
 * What the page wrote that this browser would not take without a gesture, for one tap to write
 * (`write` from that tap's click); null once it is written or replaced.
 */
export type ViewerClipboardOffer = (items: readonly EditingClipboardPayloadItem[] | null) => void;

/**
 * How long a person's click, Enter or Space keeps a write armed for what the page copies in
 * answer: Chromium's own transient activation, the window the page's write is attributed in.
 */
export const viewerClipboardActivationMs = 5_000;
/** Someone who clicks Copy and turns to another app at once has it there. */
const leavingMs = 2_000;

/** Promises are handed to the browser while the gesture is still on its stack. */
export class ViewerClipboard {
  readonly #onError: (message: string) => void;
  readonly #native: NativeViewerClipboardWrite | undefined;
  readonly #onOffer: ViewerClipboardOffer | undefined;
  readonly #arms = new Set<ClipboardArm>();
  readonly #inFront: () => boolean;
  #activation: {
    arm: ClipboardArm;
    at: number;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  constructor(
    onError: (message: string) => void,
    native?: NativeViewerClipboardWrite,
    onOffer?: ViewerClipboardOffer,
    inFront: () => boolean = windowInForeground,
  ) {
    this.#onError = onError;
    this.#native = native;
    this.#onOffer = onOffer;
    this.#inFront = inFront;
  }
  arm(reason: "copy" | "cut" | "activation", html = true): ClipboardArm {
    let resolve!: (items: readonly EditingClipboardPayloadItem[]) => void;
    let reject!: (reason: Error) => void;
    let canceled = false;
    let settled = false;
    // Said only once there is something to write: a browser may refuse a write armed for a
    // Space or Return before anything was copied, and a person who only typed was never asking.
    let copied = false;
    let failure: string | null = null;
    const fail = (message: string) => {
      // A page's own write the browser refused is offered for one tap (`written`), not refused.
      if (canceled || (reason === "activation" && this.#onOffer)) return;
      if (copied) this.#onError(message);
      else failure = message;
    };
    const payload = new Promise<readonly EditingClipboardPayloadItem[]>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    let write: Promise<void>;
    if (this.#native) write = payload.then((items) => this.#native!(items));
    else {
      const plain = payload.then((items) => this.#blob(items, "text/plain"));
      const representations: Record<string, Promise<Blob>> = { "text/plain": plain };
      // Some browsers throw before consuming a ClipboardItem's promises.
      void plain.catch(() => false);
      if (html) {
        const rich = payload.then((items) => this.#blob(items, "text/html"));
        void rich.catch(() => false);
        representations["text/html"] = rich;
      }
      try {
        if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write)
          throw new UnsupportedClipboard();
        write = navigator.clipboard.write([new ClipboardItem(representations)]);
      } catch (error) {
        write = Promise.reject(error);
      }
    }
    const done = write
      .then(
        () => true,
        (error: unknown) => {
          // Classified by kind, never said in the browser's own words.
          fail(
            error instanceof DOMException && error.name === "NotAllowedError"
              ? "Allow clipboard access for this page in your browser, then copy again."
              : error instanceof UnsupportedClipboard
                ? "This browser cannot write a remote clipboard from a gesture."
                : "The local clipboard could not be written.",
          );
          return false;
        },
      )
      .finally(() => this.#arms.delete(arm));
    const arm: ClipboardArm = {
      done,
      resolve: (items) => {
        if (settled) return;
        settled = true;
        if (!items.some((item) => item.type === "text/plain" || item.type === "text/html")) {
          canceled = true;
          reject(new Error("The clipboard has no text representation."));
          this.#onError("Copy Image from streamed pages is not supported. Copy text instead.");
          return;
        }
        copied = true;
        resolve(items);
        if (failure) this.#onError(failure);
      },
      reject: () => {
        if (settled) return;
        settled = true;
        canceled = true;
        reject(new Error("No remote clipboard data was produced."));
      },
    };
    // Native writes and unsupported web APIs still observe the payload rejection.
    void payload.catch(() => false);
    this.#arms.add(arm);
    return arm;
  }
  #blob(items: readonly EditingClipboardPayloadItem[], type: "text/plain" | "text/html"): Blob {
    const item = items.find((item) => item.type === type);
    if (item) return new Blob([new Uint8Array(item.bytes)], { type });
    if (type === "text/html") {
      const text = items.find((item) => item.type === "text/plain");
      if (text) {
        const escaped = new TextDecoder()
          .decode(text.bytes)
          .replaceAll("&", "&amp;")
          .replaceAll("<", "&lt;")
          .replaceAll(">", "&gt;");
        return new Blob([`<pre>${escaped}</pre>`], { type });
      }
    }
    return new Blob([], { type });
  }
  /**
   * A person's click, Enter or Space on the page, whatever the target's clipboard: what the page
   * copies in answer is written under this gesture (`written`).
   */
  armActivation(): void {
    this.#clearActivation();
    const arm = this.arm("activation");
    const timer = setTimeout(() => this.#clearActivation(), viewerClipboardActivationMs);
    this.#activation = { arm, at: Date.now(), timer };
  }
  #clearActivation(): void {
    if (!this.#activation) return;
    clearTimeout(this.#activation.timer);
    this.#activation.arm.reject();
    this.#activation = null;
  }
  /**
   * What the page copied: written under the gesture that armed it, else directly. A browser that
   * refuses a write without a gesture (Safari, Firefox) gets it offered for one tap instead, as does
   * the desktop app behind another one, where a browser would refuse by itself.
   */
  async written(items: readonly EditingClipboardPayloadItem[]): Promise<void> {
    const activation = this.#activation;
    const leaving = activation && Date.now() - activation.at <= leavingMs;
    if (this.#native && !this.#inFront() && !leaving) this.#clearActivation();
    else if (activation) {
      clearTimeout(activation.timer);
      this.#activation = null;
      activation.arm.resolve(items);
      if (await activation.arm.done) {
        this.#onOffer?.(null);
        return;
      }
    } else {
      try {
        await this.write(items);
        this.#onOffer?.(null);
        return;
      } catch (error) {
        // What no tap can fix (an image, a browser with no clipboard) is said as it is.
        if (error instanceof Refusal || !this.#onOffer) throw error;
      }
    }
    if (items.some((item) => item.type === "text/plain" || item.type === "text/html"))
      this.#onOffer?.(items);
  }
  async write(items: readonly EditingClipboardPayloadItem[]): Promise<void> {
    if (!items.some((item) => item.type === "text/plain" || item.type === "text/html"))
      throw new Refusal("Copy Image from streamed pages is not supported. Copy text instead.");
    if (this.#native) return this.#native(items);
    if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) {
      // A browser without clipboard items may still write plain text.
      const plain = items.find((item) => item.type === "text/plain");
      if (plain && navigator.clipboard?.writeText)
        return navigator.clipboard.writeText(new TextDecoder().decode(plain.bytes));
      throw new Refusal("This browser cannot write the remote clipboard.");
    }
    const representations: Record<string, Blob> = {};
    for (const item of items)
      if (item.type === "text/plain" || item.type === "text/html")
        representations[item.type] = new Blob([new Uint8Array(item.bytes)], { type: item.type });
    if (!Object.keys(representations).length)
      throw new Refusal("The remote clipboard has no supported text representation.");
    await navigator.clipboard.write([new ClipboardItem(representations)]);
  }
  dispose(): void {
    this.#clearActivation();
    for (const arm of this.#arms) arm.reject();
    this.#arms.clear();
  }
}

class UnsupportedClipboard extends Error {}
