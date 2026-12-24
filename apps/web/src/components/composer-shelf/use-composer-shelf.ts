import { useMemo } from "react";
import {
  composerShelf,
  type ComposerShelf,
  type ShelfMediaInput,
  type ShelfPlaceInput,
  type ShelfPlaceKind,
  type ShelfTransfer,
} from "@opensteer/client/composer-shelf";
import type { StagedAttachment } from "../attachments/use-staged-attachments.js";
import type { ComposerQuote } from "../composer.js";
import type { ContextChip } from "../workspace/composer-context.js";

/** The shelf a web composer draws: its places as chips, its files as staged. */
export type WebComposerShelf = ComposerShelf<ContextChip, StagedAttachment>;

/**
 * Everything a web draft carries beside its words, as one shelf: the quote it
 * answers, the places `ComposerContext` holds, the files `useStagedAttachments`
 * holds, a drag over the composer and why files were not added.
 */
export function useComposerShelf(input: {
  readonly chips: readonly ContextChip[];
  readonly dropping: boolean;
  readonly items: readonly StagedAttachment[];
  readonly notice: string | null;
  readonly quote: ComposerQuote | null;
  /** Files in a message already on its way, which can no longer be taken out. */
  readonly sending: ReadonlySet<string>;
}): WebComposerShelf {
  const { chips, dropping, items, notice, quote, sending } = input;
  return useMemo(
    () =>
      composerShelf({
        dropping,
        media: items.map((item) => mediaInput(item, sending.has(item.localId))),
        notice,
        places: chips.map(placeInput),
        reply: quote,
      }),
    [chips, dropping, items, notice, quote, sending],
  );
}

function placeInput(chip: ContextChip): ShelfPlaceInput<ContextChip> {
  const page = chip.part?.type === "browser-page" ? chip.part : null;
  const kind = placeKind(chip);
  return {
    auto: chip.auto,
    detail: kind === "page" ? siteName(chip.site) : chip.computer,
    key: chip.key,
    kind,
    source: chip,
    // Gone outranks a read still under way: what is greyed out is what was closed.
    state: chip.gone ? "gone" : chip.pending ? "reading" : "ready",
    title: chip.title,
    url: page?.url ?? (chip.icon.kind === "site" ? chip.icon.url : null),
  };
}

function placeKind(chip: ContextChip): ShelfPlaceKind {
  const type = chip.part?.type ?? null;
  if (type === "computer-app" || (type === null && chip.icon.kind === "app")) return "app";
  if (type === "phone" || (type === null && chip.icon.kind === "phone")) return "phone";
  return "page";
}

/** A chip's site is an origin once read, a host name before: the piece wants the host. */
function siteName(site: string | null): string | null {
  if (!site) return null;
  try {
    return new URL(site).hostname || site;
  } catch {
    return site;
  }
}

const transfers: Record<StagedAttachment["status"], ShelfTransfer> = {
  checking: "checking",
  failed: "failed",
  ready: "ready",
  uploading: "uploading",
  waiting: "paused",
};

function mediaInput(item: StagedAttachment, sending: boolean): ShelfMediaInput<StagedAttachment> {
  return {
    error: item.error,
    key: item.localId,
    mediaType: item.mediaType,
    name: item.name,
    preview: item.previewUrl,
    retryable: item.retryable,
    progress: item.progress,
    sizeBytes: item.sizeBytes,
    source: item,
    transfer: sending ? "sending" : transfers[item.status],
  };
}
