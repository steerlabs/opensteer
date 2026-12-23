import { isRecord } from "@opensteer/shared/isRecord";
import { lineDiff, splitLines, type DiffLine } from "@opensteer/shared/lineDiff";

export type { DiffLine };

/** What one step did to one file. */
export interface FileDiff {
  readonly path: string;
  readonly movedTo?: string;
  readonly change: "added" | "changed" | "deleted";
  readonly added: number;
  readonly removed: number;
  /** Nothing to draw line by line. */
  readonly binary: boolean;
  readonly lines: readonly DiffLine[];
}

const pathKeys = ["file_path", "path", "filePath", "notebook_path", "target_file", "TargetFile"];
const beforeKeys = ["old_string", "oldText", "oldString", "old_str", "TargetContent"];
const afterKeys = ["new_string", "newText", "newString", "new_str", "ReplacementContent"];
const wholeKeys = ["content", "contents", "file_text", "CodeContent", "new_source"];
const patchKeys = ["patch", "patchText", "input", "diff"];

/**
 * The files an edit changed, read from what its engine sent: a patch, the text it took out and
 * put in, or a file written whole. An engine whose call names only the file gives the change back
 * as unified diff text. Null when neither says what changed.
 */
export function fileDiffs(name: string, args: unknown, output: string): readonly FileDiff[] | null {
  const sent = typeof args === "string" ? patchDiffs(args) : isRecord(args) ? sentDiffs(args) : [];
  if (sent.length > 0) return sent;
  const path = isRecord(args) ? text(args, pathKeys) : null;
  const returned = patchDiffs(output, path);
  if (returned.length > 0) return returned;
  return name === "delete" && path ? [fileDiff(path, "deleted", [])] : null;
}

function sentDiffs(args: Record<string, unknown>): readonly FileDiff[] {
  if (Array.isArray(args.changes)) return args.changes.filter(isRecord).flatMap(codexChange);
  const path = text(args, pathKeys);
  if (path) {
    const parts = [args.edits, args.ReplacementChunks].find(Array.isArray) ?? [args];
    const lines = parts.filter(isRecord).flatMap((part, index) => {
      const before = text(part, beforeKeys);
      const after = text(part, afterKeys);
      if (before === null && after === null) return [];
      const gap: DiffLine[] = index > 0 ? [{ kind: "gap", text: "" }] : [];
      return [...gap, ...lineDiff(before ?? "", after ?? "")];
    });
    if (lines.length > 0) return [fileDiff(path, "changed", lines)];
    const whole = text(args, wholeKeys);
    if (whole !== null) return [fileDiff(path, "changed", lineDiff("", whole), whole)];
  }
  return patchDiffs(text(args, patchKeys) ?? "", path);
}

/** Codex: a file added or deleted comes as its content, one updated as unified hunks. */
function codexChange(change: Record<string, unknown>): readonly FileDiff[] {
  if (typeof change.path !== "string") return [];
  const kind = isRecord(change.kind) ? change.kind.type : change.kind;
  const diff = typeof change.diff === "string" ? change.diff : "";
  if (kind === "add") return [fileDiff(change.path, "added", lineDiff("", diff), diff)];
  if (kind === "delete") return [fileDiff(change.path, "deleted", lineDiff(diff, ""), diff)];
  const movedTo = isRecord(change.kind) ? change.kind.move_path : undefined;
  return [
    {
      ...fileDiff(change.path, "changed", hunkLines(splitLines(diff)), diff),
      ...(typeof movedTo === "string" && movedTo ? { movedTo } : {}),
    },
  ];
}

/**
 * Files of a unified diff, or of the `*** Begin Patch` form models write. Hunks that name no file
 * are the call's own.
 */
function patchDiffs(patch: string, own: string | null = null): readonly FileDiff[] {
  const files: { path: string; movedTo?: string; change: FileDiff["change"]; body: string[] }[] =
    [];
  let previous = "";
  for (const line of splitLines(patch)) {
    const named = /^\*\*\* (Add|Update|Delete) File: (.+)$/u.exec(line);
    const moved = /^\*\*\* Move to: (.+)$/u.exec(line);
    const after = previous.startsWith("--- ") ? /^\+\+\+ (.+)$/u.exec(line) : null;
    const current = files.at(-1);
    if (named)
      files.push({
        path: named[2]!,
        change: named[1] === "Add" ? "added" : named[1] === "Delete" ? "deleted" : "changed",
        body: [],
      });
    else if (after) {
      const from = patchPath(previous.slice(4));
      const to = patchPath(after[1]!);
      // The `---` line was read as the end of the file before it.
      if (current?.body.at(-1) === previous) current.body.pop();
      files.push({
        path: to ?? from ?? "",
        change: from === null ? "added" : to === null ? "deleted" : "changed",
        body: [],
      });
    } else if (moved && current) current.movedTo = moved[1]!;
    else current?.body.push(line);
    previous = line;
  }
  if (files.length === 0)
    return own && /^@@/mu.test(patch)
      ? [fileDiff(own, "changed", hunkLines(splitLines(patch)), patch)]
      : [];
  return files
    .filter(({ path }) => path)
    .map(({ body, change, movedTo, path }) => ({
      ...fileDiff(path, change, hunkLines(body), body.join("\n")),
      ...(movedTo ? { movedTo } : {}),
    }));
}

/** `a/src/x.ts` and a trailing time are Git's; `/dev/null` is no file. */
function patchPath(value: string): string | null {
  const path = value.split("\t", 1)[0]!.trim();
  return path === "/dev/null" ? null : path.replace(/^[ab]\//u, "");
}

function hunkLines(body: readonly string[]): readonly DiffLine[] {
  const lines: DiffLine[] = [];
  for (const line of body) {
    if (line.startsWith("@@")) {
      if (lines.length > 0) lines.push({ kind: "gap", text: "" });
    } else if (line.startsWith("+")) lines.push({ kind: "added", text: line.slice(1) });
    else if (line.startsWith("-")) lines.push({ kind: "removed", text: line.slice(1) });
    else if (line.startsWith(" ") || line === "")
      lines.push({ kind: "context", text: line.slice(1) });
  }
  return lines;
}

function fileDiff(
  path: string,
  change: FileDiff["change"],
  lines: readonly DiffLine[],
  source = "",
): FileDiff {
  const binary = source.includes("\0") || /^(?:Binary files |GIT binary patch)/mu.test(source);
  const count = (kind: DiffLine["kind"]) => lines.filter((line) => line.kind === kind).length;
  return {
    path,
    change,
    added: binary ? 0 : count("added"),
    removed: binary ? 0 : count("removed"),
    binary,
    lines: binary ? [] : lines,
  };
}

function text(record: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) if (typeof record[key] === "string") return record[key];
  return null;
}

/** What a file's heading says beside its name, when it was not simply changed. */
export function fileDiffNote(file: FileDiff): string | null {
  if (file.movedTo) return `Moved to ${file.movedTo}`;
  if (file.change === "added") return "New file";
  if (file.change === "deleted") return "Deleted";
  return null;
}

/** The counts as a screen reader says them. */
export function fileDiffCounts({ added, removed }: FileDiff): string {
  const lines = (count: number) => `${count} ${count === 1 ? "line" : "lines"}`;
  return `${lines(added)} added, ${lines(removed)} removed`;
}

/** Lines drawn before a reader asks for the rest of a file. */
export const fileDiffPreviewLines = 200;
