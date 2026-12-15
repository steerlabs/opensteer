import {
  DictationAvailabilitySchema,
  DictationEventSchema,
  DictationSessionInputSchema,
  type DictationAvailability,
  type DictationEvent,
  type DictationError,
} from "@opensteer/protocol/dictation";
import type { DictationHelperClient } from "./helper-client.js";
import type { WebContents } from "electron";
import { desktopBridgeChannels } from "../bridge/desktop-bridge-channels.js";

type EndedEvent = Extract<DictationEvent, { type: "ended" }>;

type Active = { session: string; owner: WebContents; seq: number; cleanup: () => void };
export class DictationService {
  #active: Active | null = null;
  #closed = false;
  #used = new Set<string>();
  /** Apple's helper on a Mac; on Windows or Linux, that computer's own engine when it has one. */
  readonly #client: DictationHelperClient;
  private readonly options: {
    client: DictationHelperClient;
    /**
     * A Windows or Linux computer's own speech engine (`local-whisper-provider.ts`), which
     * answers for itself whether it can dictate. Never used on a Mac.
     */
    local?: DictationHelperClient;
    /** False where this launch runs no native helpers (a trial): unavailable, as off macOS. */
    enabled?: boolean;
    platform: string;
    arch: string;
    osMajor: number;
    translated?: boolean;
    openSettings: () => Promise<void>;
  };
  constructor(options: DictationService["options"]) {
    this.options = options;
    this.#client = this.#localPlatform() ? options.local! : options.client;
    this.#client.subscribe(
      (event) => this.#receive(event),
      () => this.#terminate("service-unavailable"),
    );
  }
  async availability(): Promise<DictationAvailability> {
    const unavailable = this.#ineligible();
    if (unavailable) return unavailable;
    return DictationAvailabilitySchema.parse(await this.#client.call("availability"));
  }
  #localPlatform(): boolean {
    return (
      (this.options.platform === "win32" || this.options.platform === "linux") &&
      this.options.local !== undefined
    );
  }
  #ineligible(): DictationAvailability | null {
    // A Windows or Linux engine says itself what it lacks; it has no macOS version or chip.
    if (this.options.enabled !== false && this.#localPlatform()) return null;
    if (this.options.enabled === false || this.options.platform !== "darwin")
      return { available: false, reason: "platform" };
    if (this.options.osMajor < 25) return { available: false, reason: "os" };
    if (this.options.arch !== "arm64" || this.options.translated)
      return { available: false, reason: "hardware" };
    return null;
  }
  async command(
    owner: WebContents,
    method: "start" | "download" | "stop" | "cancel",
    input: unknown,
  ): Promise<void> {
    const { session } = DictationSessionInputSchema.parse(input);
    if (this.#closed || owner.isDestroyed()) throw new Error("Dictation is closed");
    if (method === "stop" || method === "cancel") {
      if (this.#active?.owner !== owner || this.#active.session !== session) return;
    } else {
      if (this.#ineligible()) throw new Error("Dictation is unavailable on this system");
      if (this.#active?.session === session && this.#active.owner === owner) return;
      if (this.#used.has(session)) throw new Error("Dictation session has already ended");
      this.#used.add(session);
      if (this.#active) {
        this.#send(owner, { type: "ended", session, seq: 1, reason: "failed", error: "busy" });
        return;
      }
      const cancel = () => {
        if (this.#active?.owner !== owner) return;
        const active = this.#active;
        this.#terminate(null, false);
        void this.#client.call("cancel", active.session).catch(() => undefined);
      };
      owner.once("destroyed", cancel);
      owner.once("render-process-gone", cancel);
      const navigating = (_event: unknown, _url: string, inPlace: boolean, mainFrame: boolean) => {
        if (mainFrame && !inPlace) cancel();
      };
      owner.on("did-start-navigation", navigating);
      this.#active = {
        owner,
        session,
        seq: 0,
        cleanup: () => {
          owner.removeListener("destroyed", cancel);
          owner.removeListener("render-process-gone", cancel);
          owner.removeListener("did-start-navigation", navigating);
        },
      };
    }
    const active = this.#active;
    try {
      await this.#client.call(method, session);
    } catch (error) {
      if (this.#active === active) this.#terminate("service-unavailable");
      throw error;
    }
  }
  async openMicrophoneSettings(): Promise<void> {
    await this.options.openSettings();
  }
  interrupt(): void {
    const active = this.#active;
    if (!active) return;
    void this.#client.call("interrupt").catch(() => {
      if (this.#active === active) this.#terminate("service-unavailable");
    });
  }
  close(): void {
    this.#closed = true;
    this.#terminate(null, false);
    this.#client.close();
    if (this.#client !== this.options.client) this.options.client.close();
  }
  #send(owner: WebContents, event: DictationEvent): void {
    if (!owner.isDestroyed())
      owner.send(desktopBridgeChannels.dictationEvent, DictationEventSchema.parse(event));
  }
  #terminate(outcome: DictationError | EndedEvent | null, deliver = true): void {
    const active = this.#active;
    if (!active) return;
    this.#active = null;
    active.cleanup();
    const event: EndedEvent =
      typeof outcome === "object" && outcome !== null
        ? outcome
        : {
            type: "ended",
            session: active.session,
            seq: active.seq + 1,
            reason: outcome === null ? "cancelled" : "failed",
            error: outcome,
          };
    if (deliver) this.#send(active.owner, event);
  }
  #receive(value: unknown): void {
    const parsed = DictationEventSchema.safeParse(value);
    if (!parsed.success) {
      this.#client.disconnect();
      this.#terminate("service-unavailable");
      return;
    }
    const event = parsed.data;
    const active = this.#active;
    if (!active || event.session !== active.session || event.seq <= active.seq) return;
    if (event.seq !== active.seq + 1) {
      void this.#client.call("cancel", active.session).catch(() => undefined);
      this.#terminate("recognition-failed");
      return;
    }
    if (event.type === "ended") {
      this.#terminate(event);
      return;
    }
    active.seq = event.seq;
    this.#send(active.owner, event);
  }
}
