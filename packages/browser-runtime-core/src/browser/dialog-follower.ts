import type { BrowserDialog, BrowserSurfaceId } from "@opensteer/protocol/browser";
import type { SurfaceLedger, SurfaceLedgerEvent } from "./surface-ledger.js";

/**
 * Tells viewers about the JavaScript dialog on the page they follow, when that changed: one page,
 * or, with none named, whichever page is active. It publishes as each ledger event arrives, before
 * the surface list that follows it, so a viewer never shows one page's dialog over another page.
 */
export class DialogFollower {
  readonly #ledger: SurfaceLedger;
  readonly #surfaceId: BrowserSurfaceId | undefined;
  readonly #publish: (dialog: BrowserDialog | null) => void;
  #dialog: BrowserDialog | null = null;
  #unsubscribe: (() => void) | null = null;

  constructor(
    ledger: SurfaceLedger,
    surfaceId: BrowserSurfaceId | undefined,
    publish: (dialog: BrowserDialog | null) => void,
  ) {
    this.#ledger = ledger;
    this.#surfaceId = surfaceId;
    this.#publish = publish;
  }

  /** The dialog open on the page followed, which its viewer can answer. */
  current(): BrowserDialog | null {
    const surfaceId = this.#surfaceId ?? this.#ledger.active()?.surface.id;
    return surfaceId ? this.#ledger.dialogOf(surfaceId) : null;
  }

  /**
   * Starts following. What a named page shows now is published at once, no dialog included: the one
   * its viewer last heard of may have been answered while nobody followed the page.
   */
  start(): void {
    if (this.#unsubscribe) return;
    this.#unsubscribe = this.#ledger.subscribe((event) => this.#onLedgerEvent(event));
    if (!this.#surfaceId) return;
    this.#dialog = this.current();
    this.#publish(this.#dialog);
  }

  close(): void {
    this.#unsubscribe?.();
    this.#unsubscribe = null;
  }

  #onLedgerEvent(event: SurfaceLedgerEvent): void {
    if (event.type === "closed") {
      this.close();
      return;
    }
    if (
      event.type === "dialog-event" ||
      event.type === "popup" ||
      event.type === "geometry" ||
      event.type === "navigation.committed" ||
      event.type === "resized"
    )
      return;
    this.#update();
  }

  #update(): void {
    const dialog = this.current();
    if (this.#dialog?.id === dialog?.id) return;
    this.#dialog = dialog;
    this.#publish(dialog);
  }
}
