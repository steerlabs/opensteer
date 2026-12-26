import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import {
  chatLeavesOut,
  chatRows,
  groupTranscriptEntries,
  readsAsConversation,
} from "../host/agent-activity-model.js";
import type { HostClient, ThreadSummary } from "../host/client.js";
import type { EarlierPageState } from "../host/conversation-presentation.js";
import type { ThreadViewState } from "../host/scoped-thread-reader.js";
import { useThreadTranscriptSelector } from "./use-thread-transcript.js";

/** A chat opens on at least this many rows, while there is history to fill it from. */
const openingRows = 12;

const cutOf = (view: ThreadViewState) => `${view.generation}:${view.cuts}`;

export interface ThreadHistory {
  /** The reader asked this screen for all a chat did. */
  readonly whole: boolean;
  /** It reads as messages, each reply's steps in its Activity: a voice call, or a chat. */
  readonly conversational: boolean;
  /** Only what is said in a chat is shown. */
  readonly chat: boolean;
  readonly earlier: EarlierPageState;
  /** Nothing said in the chat is loaded. */
  readonly silent: boolean;
  /** More of the chat is on its way, or asked for as soon as it can be. */
  readonly opening: boolean;
  readonly loadEarlier: () => void;
  /** Stays the same function while the task is on screen. */
  readonly showWhole: (whole: boolean) => void;
}

/**
 * How one screen reads a task back. A chat shows its whole transcript, as any task does, while the
 * reader asks this screen for it, or once a search or a link (`target`) names something the chat
 * itself leaves out.
 *
 * What came last in a chat can be mostly its own work, which it does not show, so it reads back by
 * itself until it has something to open on. A page that fails or brings nothing leaves the next one
 * to the reader, until the transcript is cut again: a new cut can start at the very same row.
 */
export function useThreadHistory(
  client: HostClient,
  thread: Pick<ThreadSummary, "id" | "chat" | "purpose"> | null,
  view: Pick<ThreadViewState, "entries" | "hasMore" | "synchronized">,
  options: {
    /** What a search or a link names; a new object for each time it does. */
    readonly target: { readonly id: string } | null;
    /** A page it asked for by itself is about to land above what is on screen. */
    readonly onFill?: () => void;
    /** What `target` names, which the chat left out, is on screen now. */
    readonly onFound?: () => void;
  },
): ThreadHistory {
  const { entries, hasMore, synchronized } = view;
  const threadId = thread?.id ?? null;
  const [whole, setWhole] = useState(false);
  const conversational = !whole && thread !== null && readsAsConversation(thread);
  const chat = conversational && thread.chat === true;
  // Only a chat reads back by itself, so no other task draws again for a cut that changed nothing.
  const cut = useThreadTranscriptSelector(chat ? client : null, threadId, cutOf, Object.is, false);
  const [earlier, setEarlier] = useState<EarlierPageState>("idle");
  /** The cut it stopped reading back by itself. */
  const [stopped, setStopped] = useState<string | null>(null);
  const reading = useRef<object | null>(null);

  const loadEarlier = useCallback(() => {
    if (threadId === null || !hasMore || reading.current !== null) return;
    const page = {};
    reading.current = page;
    const land = (state: EarlierPageState, landed: boolean) => {
      if (reading.current !== page) return;
      reading.current = null;
      setEarlier(state);
      if (!landed) setStopped(cut);
    };
    setEarlier("loading");
    (chat
      ? client.loadEarlierTranscript(threadId, { chat: true })
      : client.loadEarlierTranscript(threadId)
    ).then(
      (landed) => land("idle", landed),
      () => land("failed", false),
    );
  }, [chat, client, cut, hasMore, threadId]);

  const rows = useMemo(
    () => (chat ? chatRows(groupTranscriptEntries(entries)).length : 0),
    [chat, entries],
  );
  const short = chat && hasMore && rows < openingRows && stopped !== cut;
  const fill = useEffectEvent(() => {
    options.onFill?.();
    loadEarlier();
  });
  useEffect(() => {
    if (short && synchronized && earlier !== "loading") fill();
  }, [earlier, short, synchronized]);

  const showWhole = useCallback(
    (next: boolean) => {
      // Pages read for the chat passed over its own work, which the whole would not say.
      if (next && threadId !== null) client.showWholeTranscript(threadId);
      reading.current = null;
      setEarlier("idle");
      setStopped(null);
      setWhole(next);
    },
    [client, threadId],
  );

  const { target } = options;
  const sought = useRef<object | null>(null);
  const found = useEffectEvent((sent: { readonly id: string }) => {
    if (sent === target) options.onFound?.();
  });
  useEffect(() => {
    if (target === null || threadId === null || sought.current === target) return;
    if (!entries.some(({ id }) => id === target.id)) return;
    sought.current = target;
    if (!chat || !chatLeavesOut(entries, target.id)) return;
    showWhole(true);
    // It can have been in a page read for the chat, which just went.
    void client
      .loadEarlierTranscript(threadId, { throughItemId: target.id })
      .catch(() => undefined)
      .then(() => found(target));
  }, [chat, client, entries, showWhole, target, threadId]);

  return {
    whole,
    conversational,
    chat,
    earlier,
    silent: chat && rows === 0,
    opening: chat && (earlier === "loading" || short),
    loadEarlier,
    showWhole,
  };
}
