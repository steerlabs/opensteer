/**
 * How many questions wait on the reader, in words for a screen reader: what the Menu's name and
 * the dock's Tasks say, the dock's amber dot by its colour. One phrase wherever the count is said,
 * so the two never read as different things.
 */
export function attentionPhrase(count: number): string {
  return `${count} waiting for your answer`;
}
