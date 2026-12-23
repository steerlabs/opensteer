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
  maxRecords = Infinity,
): Message[] {
  const human = (message: Message) =>
    message.author.kind === "human" &&
    !message.content.some(
      (part) => part.type === "text" && /^\s*\/compact(?:\s|$)/u.test(part.text),
    );
  const activity = (message: Message) =>
    message.author.kind === "platform" &&
    (message.author.cause === "command" || message.author.cause === "file-change");
  const priority = new Set([
    messages.findLastIndex(human),
    messages.findLastIndex((message) => message.kind === "assistant"),
    messages.findIndex(human),
    messages.findLastIndex(activity),
    messages.findLastIndex(
      (message) => message.author.kind === "platform" && message.author.cause === "file-change",
    ),
  ]);
  for (let i = messages.length - 1; i >= 0; i--) if (!activity(messages[i]!)) priority.add(i);
  for (let i = messages.length - 1; i >= 0; i--) priority.add(i);
  const selected = new Set<number>();
  for (const i of priority) {
    if (budget <= 0 || selected.size >= maxRecords) break;
    if (i < 0) continue;
    const size = recordBytes(messages[i]!) + (selected.size ? 1 : 0); // JSON comma
    if (size > budget) continue;
    budget -= size;
    selected.add(i);
  }
  return messages.filter((_, i) => selected.has(i));
}
