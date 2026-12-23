export interface DiffLine {
  /** A `gap` stands for unchanged lines left out between two parts of a file. */
  readonly kind: "added" | "context" | "gap" | "removed";
  readonly text: string;
}

const contextLines = 3;
/** Past this many line pairs the changed middle is shown as taken out and put in, whole. */
const maxCompared = 4_000_000;

/** What changed between two texts, by line, with a few unchanged lines around each change. */
export function lineDiff(before: string, after: string): readonly DiffLine[] {
  const old = splitLines(before);
  const next = splitLines(after);
  let head = 0;
  while (head < old.length && head < next.length && old[head] === next[head]) head += 1;
  let tail = 0;
  while (
    tail < old.length - head &&
    tail < next.length - head &&
    old[old.length - 1 - tail] === next[next.length - 1 - tail]
  )
    tail += 1;
  const context = (line: string): DiffLine => ({ kind: "context", text: line });
  return withoutDistantContext([
    ...old.slice(0, head).map(context),
    ...changedLines(old.slice(head, old.length - tail), next.slice(head, next.length - tail)),
    ...old.slice(old.length - tail).map(context),
  ]);
}

/** The same change as unified diff text, for a store that keeps text. */
export function unifiedDiff(path: string, before: string | null, after: string): string {
  const mark = { added: "+", context: " ", gap: "", removed: "-" } as const;
  return [
    before === null ? "--- /dev/null" : `--- a/${path}`,
    `+++ b/${path}`,
    "@@ @@",
    ...lineDiff(before ?? "", after).map(({ kind, text }) =>
      kind === "gap" ? "@@ @@" : mark[kind] + text,
    ),
  ].join("\n");
}

/** A text's lines; the line break that ends the last one is not another line. */
export function splitLines(text: string): readonly string[] {
  if (text === "") return [];
  const lines = text.split(/\r?\n/u);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function changedLines(old: readonly string[], next: readonly string[]): readonly DiffLine[] {
  const removed = (text: string): DiffLine => ({ kind: "removed", text });
  const added = (text: string): DiffLine => ({ kind: "added", text });
  if (old.length === 0 || next.length === 0 || old.length * next.length > maxCompared)
    return [...old.map(removed), ...next.map(added)];
  // The longest run of lines both have in common, counted from each pair to the end.
  const width = next.length + 1;
  const common = new Uint32Array((old.length + 1) * width);
  for (let i = old.length - 1; i >= 0; i -= 1)
    for (let j = next.length - 1; j >= 0; j -= 1)
      common[i * width + j] =
        old[i] === next[j]
          ? common[(i + 1) * width + j + 1]! + 1
          : Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);
  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < old.length && j < next.length) {
    if (old[i] === next[j]) {
      lines.push({ kind: "context", text: old[i]! });
      i += 1;
      j += 1;
    } else if (common[(i + 1) * width + j]! >= common[i * width + j + 1]!) {
      lines.push(removed(old[i]!));
      i += 1;
    } else {
      lines.push(added(next[j]!));
      j += 1;
    }
  }
  return [...lines, ...old.slice(i).map(removed), ...next.slice(j).map(added)];
}

function withoutDistantContext(lines: readonly DiffLine[]): readonly DiffLine[] {
  const near = new Uint8Array(lines.length);
  lines.forEach(({ kind }, at) => {
    if (kind === "context") return;
    near.fill(1, Math.max(0, at - contextLines), at + contextLines + 1);
  });
  const kept: DiffLine[] = [];
  lines.forEach((line, at) => {
    if (near[at]) kept.push(line);
    else if (kept.length > 0 && kept.at(-1)!.kind !== "gap") kept.push({ kind: "gap", text: "" });
  });
  if (kept.at(-1)?.kind === "gap") kept.pop();
  return kept;
}
