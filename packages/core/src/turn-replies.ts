import { z } from "zod";
import { normalizeToolIdentity, opensteerToolNamespace } from "./tool-identity.js";

export const MessagePhaseSchema = z.enum(["commentary", "partial_answer", "final_answer"]);
export type MessagePhase = z.infer<typeof MessagePhaseSchema>;

/** One settled turn stretch in chronological order, reduced to what decides visible answers. */
export type TurnReplyEntry =
  | {
      readonly kind: "assistant";
      readonly id: string;
      readonly text: string;
      readonly phase?: MessagePhase | null | undefined;
      readonly hasRichParts?: boolean | undefined;
    }
  | { readonly kind: "reasoning" }
  | {
      readonly kind: "tool";
      readonly namespace?: string | null | undefined;
      readonly name?: string | null | undefined;
      readonly stepKind?: string | null | undefined;
    }
  | {
      readonly kind: "work";
      /** How many steps this stands for, when a long stretch was folded into one. */
      readonly count?: number | undefined;
    };

type AssistantTurnReplyEntry = Extract<TurnReplyEntry, { readonly kind: "assistant" }>;

const RICH_STRUCTURE_RE = /(?:^#{1,6}\s+\S|^```|^\|.+\|\s*$)/m;
const LIST_ITEM_LINE_RE = /^\s*(?:[-*+]|\d+\.)\s+\S/m;
const LIST_ITEM_GLOBAL_RE = /^\s*(?:[-*+]|\d+\.)\s+\S/gm;
const LINK_RE = /(?:https?:\/\/\S|\[[^\]]+\]\([^)]+\))/i;
const QUESTION_RE = /\?(?:\s|$|[)"'\]\u3002\uff01])/u;

const INTERIM_NARRATION_START_RE =
  /^(?:now )?(?:let me|i(?:['’]ll| will| am|['’]m) (?:now |going to )?(?:check|read|look|inspect|run|search|edit|update|fix|test|verify|start|open|create|write|build|investigate|fetch|pull|push|commit|wait|watch|review|compare|trace|find|grep|scan|query|continue|proceed|try|clean|kill|stop)|i(?:['’]m| am) (?:now |still |currently )?(?:checking|reading|looking|inspecting|running|searching|editing|updating|fixing|testing|verifying|starting|opening|creating|writing|building|investigating|fetching|pulling|pushing|committing|waiting|watching|reviewing|comparing|tracing|finding|grepping|scanning|querying|continuing|proceeding|trying|cleaning|killing|stopping))\b/i;

// "Let me" also opens real answers and sign-offs, such as "Let me be clear: ..." or "Let me know ...".
const ANSWER_OPENER_RE =
  /^(?:now )?let me\s+(?:just |briefly )?(?:take a (?:moment|second) to )?(?:know|be (?:clear|honest|direct|upfront|explicit)|summari[sz]e|explain|clarify|recap|answer|restate|reiterate)\b/i;

const OPENSTEER_HOUSEKEEPING_TOOLS = new Set([
  "tab_close",
  "tab_organize",
  "tab_group_update",
  "opensteer_task_update",
  "background_wait",
]);

const CLAUDE_HOUSEKEEPING_TOOLS = new Set(["taskstop"]);

const MIN_ANSWER_LENGTH = 180;
/** Long enough to be the answer even when the agent did one more thing before signing off. */
const LONG_ANSWER_LENGTH = 400;
const THIN_REPLY_MAX_LENGTH = 260;
const SHORT_NARRATION_MAX_LENGTH = 320;
const REWRITE_PREFIX_MAX_CHARS = 8_000;
const REWRITE_MIN_DISTINCT_TOKENS = 12;
const REWRITE_MIN_LENGTH_RATIO = 0.75;
const REWRITE_MIN_EARLIER_OVERLAP = 0.72;
const REWRITE_MIN_LATER_OVERLAP = 0.55;
const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]{2,}/gu;
const UNICODE_WORD_RE = /[\p{L}\p{N}]{3,}/gu;

/** First-person progress notes such as "Let me check" or "I'm running". */
export function looksLikeInterimNarration(text: string): boolean {
  const trimmed = text.trim();
  return INTERIM_NARRATION_START_RE.test(trimmed) && !ANSWER_OPENER_RE.test(trimmed);
}

export function isShortInterimNarration(text: string): boolean {
  const trimmed = text.trim();
  return (
    trimmed.length < SHORT_NARRATION_MAX_LENGTH &&
    !trimmed.includes("\n\n") &&
    !RICH_STRUCTURE_RE.test(trimmed) &&
    !LIST_ITEM_LINE_RE.test(trimmed) &&
    looksLikeInterimNarration(trimmed)
  );
}

/** A short sign-off: no heading, code fence, table or multi-item list. */
export function isThinReply(text: string): boolean {
  const trimmed = text.trim();
  return (
    trimmed.length <= THIN_REPLY_MAX_LENGTH &&
    !RICH_STRUCTURE_RE.test(trimmed) &&
    (trimmed.match(LIST_ITEM_GLOBAL_RE)?.length ?? 0) < 2
  );
}

export function isHousekeepingTool(
  entry: Extract<TurnReplyEntry, { readonly kind: "tool" }>,
): boolean {
  if (entry.stepKind === "plan") return true;
  if (!entry.name) return false;
  const normalized = normalizeToolIdentity({
    namespace: entry.namespace ?? "",
    name: entry.name,
  });
  const namespace = normalized.namespace.trim().toLowerCase();
  const name = normalized.name.trim().toLowerCase();
  if (
    (namespace === "" || namespace === opensteerToolNamespace || namespace === "opensteer-local") &&
    OPENSTEER_HOUSEKEEPING_TOOLS.has(name)
  ) {
    return true;
  }
  if ((namespace === "" || namespace === "claude") && CLAUDE_HOUSEKEEPING_TOOLS.has(name)) {
    return true;
  }
  return false;
}

function distinctTokens(text: string): Set<string> {
  const slice = text.slice(0, REWRITE_PREFIX_MAX_CHARS).toLowerCase();
  const tokens = new Set<string>();
  for (const match of slice.matchAll(CJK_RUN_RE)) {
    const run = match[0];
    for (let index = 0; index <= run.length - 2; index += 1) {
      tokens.add(run.slice(index, index + 2));
    }
  }
  for (const match of slice.matchAll(UNICODE_WORD_RE)) {
    const word = match[0];
    if (!CJK_RUN_RE.test(word)) {
      tokens.add(word);
    }
    CJK_RUN_RE.lastIndex = 0;
  }
  return tokens;
}

/**
 * True when `later` looks like a near-identical substantive rewrite of `earlier` (for example
 * after a Stop hook asked the agent to revise and reissue its full reply), so we do not show two
 * redundant full replies back-to-back. Conservative by design: a duplicate is cosmetic, while a
 * buried distinct answer loses information.
 */
export function isLikelyRewriteOf(
  earlier: Pick<AssistantTurnReplyEntry, "text" | "hasRichParts">,
  later: Pick<AssistantTurnReplyEntry, "text" | "hasRichParts">,
): boolean {
  // Never drop an earlier answer that carries files, pages, or places as a text-only rewrite.
  if (earlier.hasRichParts === true) return false;
  const earlierTrimmed = earlier.text.trim();
  const laterTrimmed = later.text.trim();
  if (!earlierTrimmed || !laterTrimmed) return false;
  if (laterTrimmed.length < earlierTrimmed.length * REWRITE_MIN_LENGTH_RATIO) return false;
  const earlierTokens = distinctTokens(earlierTrimmed);
  if (earlierTokens.size < REWRITE_MIN_DISTINCT_TOKENS) return false;
  const laterTokens = distinctTokens(laterTrimmed);
  if (laterTokens.size === 0) return false;
  let shared = 0;
  for (const token of earlierTokens) {
    if (laterTokens.has(token)) shared += 1;
  }
  return (
    shared / earlierTokens.size >= REWRITE_MIN_EARLIER_OVERLAP &&
    shared / laterTokens.size >= REWRITE_MIN_LATER_OVERLAP
  );
}

/**
 * Earlier assistant answers in a settled turn stretch that should stay visible alongside
 * `terminalId` once the turn folds:
 * 1. Explicit `phase: "final_answer"` replies (including file-only replies).
 * 2. The unphased answer a short sign-off followed, across reasoning, brief notes and
 *    housekeeping such as `tab_close` or plan updates; a long one also across one real step.
 *    Off when `allowThinHeuristic` is false: the caller cannot say what came between.
 * 3. Minus any earlier answer superseded by a near-identical full rewrite later in the stretch.
 */
export function retainedAnswerIds(
  entries: readonly TurnReplyEntry[],
  terminalId: string,
  options: { readonly allowThinHeuristic?: boolean } = {},
): readonly string[] {
  const terminalIndex = entries.findIndex(
    (entry) => entry.kind === "assistant" && entry.id === terminalId,
  );
  if (terminalIndex < 0) return [];
  const terminal = entries[terminalIndex];
  if (terminal?.kind !== "assistant") return [];

  const retained = new Set<string>();

  // 1. Keep every earlier explicit final answer with text or rich parts.
  for (let index = 0; index < terminalIndex; index += 1) {
    const entry = entries[index]!;
    if (
      entry.kind === "assistant" &&
      entry.phase === "final_answer" &&
      (entry.hasRichParts === true || entry.text.trim().length > 0)
    ) {
      retained.add(entry.id);
    }
  }

  // 2. The answer before a short sign-off.
  const terminalText = terminal.text.trim();
  if (options.allowThinHeuristic !== false && isThinReply(terminalText)) {
    let steps = 0;
    for (let cursor = terminalIndex - 1; cursor >= 0 && steps <= 1; cursor -= 1) {
      const entry = entries[cursor]!;
      if (entry.kind === "assistant") {
        const text = entry.text.trim();
        if (!entry.hasRichParts && text.length < MIN_ANSWER_LENGTH) continue;
        if (
          !entry.phase &&
          (entry.hasRichParts === true ||
            (text.length >= (steps > 0 ? LONG_ANSWER_LENGTH : terminalText.length * 1.5) &&
              !isShortInterimNarration(text)))
        )
          retained.add(entry.id);
        break;
      }
      if (entry.kind === "work") steps += entry.count ?? 1;
      else if (entry.kind === "tool" && !isHousekeepingTool(entry)) steps += 1;
    }
  }

  if (retained.size === 0) return [];

  // 3. Rewrite guard: drop an earlier kept answer if a later kept answer (or the terminal reply)
  // is a near-identical rewrite of it.
  const keptEarlier: AssistantTurnReplyEntry[] = [];
  for (let index = 0; index < terminalIndex; index += 1) {
    const entry = entries[index]!;
    if (entry.kind === "assistant" && retained.has(entry.id)) {
      keptEarlier.push(entry);
    }
  }

  const survivors: AssistantTurnReplyEntry[] = [terminal];
  const keptIds: string[] = [];
  for (let index = keptEarlier.length - 1; index >= 0; index -= 1) {
    const candidate = keptEarlier[index]!;
    const rewrittenByLater = survivors.some((later) => isLikelyRewriteOf(candidate, later));
    if (rewrittenByLater) continue;
    survivors.push(candidate);
    keptIds.push(candidate.id);
  }
  keptIds.reverse();
  return keptIds;
}

/**
 * Picks one message ID for a single-line push notification preview: the retained answer when
 * only reasoning, progress notes or housekeeping came between it and a short sign-off. A sign-off
 * that asks something, or carries a link or a file, is itself the news.
 */
export function selectNotificationAnswerId(
  entries: readonly TurnReplyEntry[],
  terminalId: string,
  options: { readonly allowThinHeuristic?: boolean } = {},
): string {
  const terminalIndex = entries.findIndex(
    (entry) => entry.kind === "assistant" && entry.id === terminalId,
  );
  const terminal = entries[terminalIndex];
  if (
    terminal?.kind !== "assistant" ||
    terminal.hasRichParts === true ||
    LINK_RE.test(terminal.text) ||
    QUESTION_RE.test(terminal.text) ||
    !isThinReply(terminal.text)
  ) {
    return terminalId;
  }
  const retained = new Set(retainedAnswerIds(entries, terminalId, options));
  for (let cursor = terminalIndex - 1; cursor >= 0 && retained.size > 0; cursor -= 1) {
    const entry = entries[cursor]!;
    if (entry.kind === "reasoning") continue;
    if (entry.kind === "tool") {
      if (!isHousekeepingTool(entry)) return terminalId;
      continue;
    }
    if (entry.kind === "work") return terminalId;
    if (retained.has(entry.id)) return entry.id;
    const text = entry.text.trim();
    if (text || entry.hasRichParts) {
      if (entry.hasRichParts || !isShortInterimNarration(text)) return terminalId;
    }
  }
  return terminalId;
}
