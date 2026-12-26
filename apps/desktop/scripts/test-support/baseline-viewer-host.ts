import { randomUUID } from "node:crypto";
import { KeyedStreamReceiver } from "@opensteer/protocol/keyed-stream";
import type {
  BrowserTabRecord,
  BrowserTabStreamMeta,
  BrowserRuntimeServerMessage,
} from "@opensteer/protocol/browser";
import {
  BrowserClientMessageSchema,
  BrowserSurfaceIdSchema,
  type BrowserServerMessage,
} from "@opensteer/protocol";
import {
  browserViewerEditingVersion,
  browserViewerMessage,
} from "../../../host/src/browser/browser-viewer-protocol.js";

export interface BaselineViewerPeer {
  readonly readyState: number;
  send(data: string | Buffer): void;
}

const open = 1;

/**
 * The Host's part between one viewer socket and a runtime attachment, as much
 * of it as the baseline viewer journey needs, with no Electron: it projects the
 * runtime's messages for the viewer, holds the viewer's one subscription, and
 * forwards the rest as that viewer's producer. Pictures travel over the media
 * link, never this socket.
 */
export class BaselineViewerHost {
  viewerVersion: 1 | 2 | undefined;
  requestedVersion: 1 | 2 | undefined;
  runtimeSnapshot: Extract<BrowserRuntimeServerMessage, { type: "browser.snapshot" }> | undefined;
  readonly tabStream = new KeyedStreamReceiver<BrowserTabRecord, BrowserTabStreamMeta>();
  readonly consumerToken = randomUUID();
  #peer: BaselineViewerPeer | undefined;
  #held: { readonly surfaceId: string; readonly subscriptionRevision?: number } | null = null;
  readonly #icons = new Map<string, string>();
  readonly #forward: (message: string) => Promise<unknown>;
  readonly #onFailure: (error: unknown) => void;

  constructor(forward: (message: string) => Promise<unknown>, onFailure: (error: unknown) => void) {
    this.#forward = forward;
    this.#onFailure = onFailure;
  }

  /** A message from the runtime, for the viewer if it reads it. */
  runtimeMessage(message: BrowserRuntimeServerMessage): void {
    const projected = this.#project(message);
    if (projected && this.#peer?.readyState === open) this.#peer.send(JSON.stringify(projected));
  }

  /** A viewer socket opened at `requestUrl`; returns what handles its messages. */
  connect(peer: BaselineViewerPeer, requestUrl: string): (data: string) => void {
    const snapshot = this.runtimeSnapshot;
    if (!snapshot) throw new Error("The runtime has not sent its snapshot.");
    this.#peer = peer;
    this.requestedVersion =
      new URL(requestUrl, "http://fixture").searchParams.get("editing") === "2" ? 2 : 1;
    this.viewerVersion = browserViewerEditingVersion(snapshot, this.requestedVersion);
    peer.send(JSON.stringify(this.#project(snapshot)!));
    return (data) => {
      const message = BrowserClientMessageSchema.parse(JSON.parse(data));
      if (message.type === "stream.subscribe") {
        if (!message.surfaceId) throw new Error("The viewer must subscribe to one surface.");
        const { surfaceId, subscriptionRevision } = message;
        this.#held = {
          surfaceId,
          ...(subscriptionRevision === undefined ? {} : { subscriptionRevision }),
        };
        const surface = this.#heldSurface();
        if (surface) peer.send(JSON.stringify(surface));
      } else if (message.type === "stream.unsubscribe") this.#held = null;
      const input = [
        "input.key",
        "input.pointer",
        "input.command",
        "clipboard.copy",
        "clipboard.cut",
        "clipboard.paste-data",
      ].includes(message.type)
        ? { ...message, consumerToken: this.consumerToken, producerId: this.consumerToken }
        : { ...message, producerId: this.consumerToken };
      void this.#forward(JSON.stringify(input)).catch(this.#onFailure);
    };
  }

  #heldSurface(): BrowserServerMessage | undefined {
    if (!this.#held) return;
    // The viewer takes no surface but one that names the subscription it answers.
    const { surfaceId, ...subscription } = this.#held;
    const row = this.tabStream.rows.get(surfaceId);
    if (!row)
      return {
        type: "browser.surface",
        surfaceId: BrowserSurfaceIdSchema.parse(surfaceId),
        ...subscription,
        surface: null,
      };
    const { icon, order: _order, openerId: _opener, sizeHolder, ...surface } = row;
    return {
      type: "browser.surface",
      surfaceId: row.id,
      ...subscription,
      surface: {
        ...surface,
        favicon: icon ? (this.#icons.get(icon) ?? null) : null,
        sizeOwner:
          sizeHolder == null ? "none" : sizeHolder === this.consumerToken ? "self" : "other",
      },
    };
  }

  #project(
    message: BrowserServerMessage | BrowserRuntimeServerMessage,
  ): BrowserServerMessage | undefined {
    if (message.type === "browser.tab.icon") {
      this.#icons.set(message.key, message.favicon);
      return;
    }
    if (message.type === "browser.snapshot" && !("surfaces" in message)) {
      this.runtimeSnapshot = message;
      const {
        cdpReplyBudget: _cdpReplyBudget,
        scriptAttachments: _scriptAttachments,
        scriptCancellation: _scriptCancellation,
        ...viewerSnapshot
      } = message;
      return browserViewerMessage({ ...viewerSnapshot, surfaces: [] }, this.viewerVersion);
    }
    if (message.type === "browser.tabs") {
      if (this.tabStream.apply(message.stream) !== "applied") return;
      return this.#heldSurface();
    }
    if (
      !this.viewerVersion &&
      [
        "browser.editing",
        "browser.contextmenu",
        "clipboard.result",
        "clipboard.part",
        "clipboard.written",
      ].includes(message.type)
    )
      return;
    return browserViewerMessage(message, this.viewerVersion);
  }
}
