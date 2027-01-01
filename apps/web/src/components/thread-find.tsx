import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ThreadMessagePage } from "@opensteer/protocol";
import {
  formatRelativeTime,
  matchSearch,
  messageAuthorName,
  searchQuery,
  searchText,
  type HostClient,
} from "@opensteer/client/host";
import { outcomeWords, runAction } from "./use-action.js";
import { messageText } from "./attachments/attachment-parts.js";
import { Icon } from "./icon.js";
import { InlineFailure } from "./notice.js";

/** The Host's cap on a query; a longer one is refused, so it is not sent. */
const queryLimit = 256;

/** One canonical message, exactly as the Host’s search returns it. */
type FoundMessage = ThreadMessagePage["messages"][number];
type Result = Pick<FoundMessage, "id" | "author" | "createdAt"> & { excerpt: string };

interface ThreadFindProps {
  readonly client: HostClient;
  /** The reader's Chat: a result that came from it says so. */
  /** Closes the panel and returns the keyboard where it came from. */
  readonly onClose: () => void;
  /**
   * Loads the surrounding window for this exact source id and moves the
   * reader to it. The caller owns scrolling, highlighting and stopping
   * tail-follow, because only it knows where the transcript is rendered.
   */
  readonly onJump: (messageId: string, phrase: string) => Promise<void>;
  readonly threadId: string;
}

/**
 * Find in conversation: a Host-side query over this Thread's messages, with
 * every result addressed by its exact source id.
 */
export function ThreadFind({ client, onClose, onJump, threadId }: ThreadFindProps) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<readonly Result[] | null>(null);
  const [nextBefore, setNextBefore] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [jumpingId, setJumpingId] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const searchVersion = useRef(0);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // Results and the Older matches cursor belong to one query in one task.
  const resetSearch = useCallback((value: string) => {
    searchVersion.current++;
    setQuery(value);
    setResults(null);
    setNextBefore(null);
    setSearching(false);
    setJumpingId(null);
    setError(null);
  }, []);

  useLayoutEffect(() => resetSearch(""), [threadId, resetSearch]);

  const runSearch = async (before?: string) => {
    const trimmed = query.trim();
    if (!trimmed) return;
    // Enter can start another request even for the same text.
    const version = ++searchVersion.current;
    setSearching(true);
    setJumpingId(null);
    setError(null);
    const outcome = await runAction(client, {
      label: "search this task",
      done: "searched",
      happened: "this task was searched",
      execute: () =>
        client.searchThreadMessages({
          query: trimmed.slice(0, queryLimit),
          threadId,
          ...(before ? { before } : {}),
        }),
    });
    if (version !== searchVersion.current) return;
    setSearching(false);
    if (outcome.kind !== "confirmed") {
      setError(outcomeWords(outcome));
      return;
    }
    const page = outcome.value;
    const words = searchQuery(trimmed);
    const hits = [...page.messages].reverse().map((message) => ({
      id: message.id,
      author: message.author,
      createdAt: message.createdAt,
      excerpt: excerpt(message, words),
    }));
    setResults((current) => (before && current ? [...current, ...hits] : hits));
    setNextBefore(page.window.nextBefore ?? null);
  };

  const jump = async (messageId: string) => {
    const version = searchVersion.current;
    setJumpingId(messageId);
    setError(null);
    const outcome = await runAction(client, {
      label: "open this message",
      done: "opened",
      happened: "this message opened",
      execute: () => onJump(messageId, searchQuery(query).join(" ")),
    });
    if (version !== searchVersion.current) return;
    setJumpingId(null);
    setError(outcomeWords(outcome));
  };

  /** Up and down walk the results without leaving the query field. */
  const moveThroughResults = (direction: 1 | -1) => {
    const rows = [...(listRef.current?.querySelectorAll<HTMLElement>("[data-find-result]") ?? [])];
    if (rows.length === 0) return;
    const index = rows.indexOf(document.activeElement as HTMLElement);
    const next = index < 0 ? (direction === 1 ? 0 : rows.length - 1) : index + direction;
    rows[Math.max(0, Math.min(rows.length - 1, next))]?.focus();
  };

  return (
    <section
      aria-label="Find in conversation"
      className="thread-find"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          onClose();
        } else if (event.key === "ArrowDown") {
          event.preventDefault();
          moveThroughResults(1);
        } else if (event.key === "ArrowUp") {
          event.preventDefault();
          moveThroughResults(-1);
        }
      }}
    >
      <div className="thread-find__bar">
        <Icon name="search" />
        <input
          aria-label="Find in conversation"
          className="text-input"
          maxLength={queryLimit}
          onChange={(event) => resetSearch(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void runSearch();
            }
          }}
          placeholder="Find in conversation…"
          ref={inputRef}
          type="search"
          value={query}
        />
        <button
          className="btn btn--small"
          disabled={searching || query.trim().length === 0}
          onClick={() => void runSearch()}
          type="button"
        >
          {searching ? "Searching…" : "Find"}
        </button>
        <button aria-label="Close find" className="icon-btn" onClick={onClose} type="button">
          <Icon name="close" />
        </button>
      </div>
      {error ? <InlineFailure>{error}</InlineFailure> : null}
      <div className="thread-find__results" ref={listRef}>
        {results === null ? (
          <p className="thread-find__hint">
            Search this conversation’s messages. A result opens the messages around it.
          </p>
        ) : results.length === 0 ? (
          <p className="thread-find__hint" role="status">
            No matching messages.
          </p>
        ) : (
          <>
            {results.map((message) => (
              <button
                className="thread-find__result"
                data-find-result
                disabled={jumpingId !== null}
                key={message.id}
                onClick={() => void jump(message.id)}
                type="button"
              >
                <span className="thread-find__result-head">
                  <span className="thread-find__result-author">
                    {messageAuthorName(message.author)}
                  </span>
                  <time dateTime={message.createdAt}>{formatRelativeTime(message.createdAt)}</time>
                </span>
                <span className="thread-find__result-excerpt">{message.excerpt}</span>
              </button>
            ))}
            {nextBefore ? (
              <button
                className="sidebar__load-more"
                disabled={searching}
                onClick={() => void runSearch(nextBefore)}
                type="button"
              >
                {searching ? "Loading…" : "Older matches"}
              </button>
            ) : null}
          </>
        )}
      </div>
    </section>
  );
}

function excerpt(message: FoundMessage, words: readonly string[]): string {
  const text = messageText(message.content).replaceAll(/\s+/gu, " ").trim();
  if (text.length === 0) return "(attachment only)";
  if (text.length <= 180) return text;
  // Try the words together first. The Host can also find them far apart.
  const fields = [{ text: searchText(text), weight: 1 }];
  const phrase = words.length > 1 ? matchSearch(fields, [words.join(" ")]) : null;
  const hit = (phrase ?? matchSearch(fields, words))?.ranges[0];
  if (!hit || hit.end <= 179) return `${text.slice(0, 179)}…`;
  const from = Math.min(Math.max(0, hit.start - 40), text.length - 179);
  return text.length - from <= 179 ? `…${text.slice(from)}` : `…${text.slice(from, from + 178)}…`;
}

/** Inline formatting can split even one word. Keep blocks and other messages separate. */
function* passageBlocks(message: HTMLElement) {
  const nodes: Text[] = [];
  function* visit(element: HTMLElement, inBody: boolean): Generator<Text[]> {
    const style = element.isConnected ? getComputedStyle(element) : element.style;
    const skip =
      (element !== message && element.hasAttribute("data-message-id")) ||
      element.matches('br, [hidden], [aria-hidden="true"]') ||
      style.display === "none" ||
      style.visibility === "hidden" ||
      style.visibility === "collapse" ||
      style.contentVisibility === "hidden";
    const inline = style.display
      ? style.display === "inline" || style.display === "contents"
      : element.matches("a, b, code, del, em, i, span, strong");
    if ((skip || !inline) && nodes.length) yield nodes.splice(0);
    if (skip) return;
    const body = inBody || element.matches(".md-prose, .input-card__plain");
    for (const child of element.childNodes) {
      if (child instanceof HTMLElement) yield* visit(child, body);
      else if (body && child instanceof Text) nodes.push(child);
    }
    if (!inline && nodes.length) yield nodes.splice(0);
  }
  yield* visit(message, false);
  if (nodes.length) yield nodes;
}

/** Measure the rendered words, even when a single paragraph is taller than the pane. */
export function centerFindPassage(scroller: HTMLElement, message: HTMLElement, phrase: string) {
  for (const nodes of passageBlocks(message)) {
    const source = nodes.map((node) => node.data).join("");
    const fields = [{ text: searchText(source.replaceAll(/\s+/gu, " ")), weight: 1 }];
    const hit = matchSearch(fields, [phrase])?.ranges[0];
    if (!hit) continue;
    // The excerpt and browser collapse whitespace. A Range needs the original offsets.
    let { start, end } = hit;
    for (const run of source.matchAll(/\s{2,}/gu)) {
      if (run.index >= end) break;
      const extra = run[0].length - 1;
      if (run.index < start) start += extra;
      end += extra;
    }
    const range = document.createRange();
    let offset = 0;
    for (const node of nodes) {
      const next = offset + node.length;
      if (start >= offset && start < next) range.setStart(node, start - offset);
      if (end <= next) {
        range.setEnd(node, end - offset);
        break;
      }
      offset = next;
    }
    const box = range.getBoundingClientRect();
    if (!box.height) continue;
    scroller.scrollTop +=
      box.top - scroller.getBoundingClientRect().top + (box.height - scroller.clientHeight) / 2;
    return true;
  }
  return false;
}
