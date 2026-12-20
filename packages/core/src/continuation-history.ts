import type { Message } from "./models.js";

/**
 * Select whole records from a chronological history. Preserve the latest
 * exchange and the opening request when possible, then fill gaps from the
 * recent end. The caller owns the encoding and envelope size.
 */
export function continuationHistory(
  messages: readonly Message[],
  budget: number,
  recordBytes: (message: Message) => number,
): Message[] {
  const human = (message: Message) => message.author.kind === "human";
  const priority = new Set([
    messages.findLastIndex(human),
    messages.findLastIndex((message) => message.kind === "assistant"),
    messages.findIndex(human),
  ]);
  for (let i = messages.length - 1; i >= 0; i--) priority.add(i);
  const selected = new Set<number>();
  for (const i of priority) {
    if (i < 0 || budget <= 0) continue;
    const size = recordBytes(messages[i]!) + (selected.size ? 1 : 0); // JSON comma
    if (size > budget) continue;
    budget -= size;
    selected.add(i);
  }
  return messages.filter((_, i) => selected.has(i));
}
