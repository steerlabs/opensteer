import { copyFile, lstat, mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { EvalCase } from "./cases.js";

export function caseChain(c: EvalCase, corpus: readonly EvalCase[]): EvalCase[] {
  if (!c.after) return [c];
  const previous = corpus.find((p) => p.id === c.after);
  if (!previous) throw new Error(`Missing predecessor ${c.after}`);
  return [...caseChain(previous, corpus), c];
}

/** Enough for a whole tuning run. All cases together take many times as much of a week's usage. */
export const usualTurns = 150;

/** The turns a run takes, with those of the cases before each one, and why it may not start. */
export function plan(
  cases: readonly EvalCase[],
  corpus: readonly EvalCase[],
  samples: number,
  maxTurns = usualTurns,
): { turns: number; refusal?: string } {
  const once = cases.flatMap((c) => caseChain(c, corpus)).flatMap((stage) => stage.turns);
  const turns = once.length * samples;
  if (turns <= maxTurns) return { turns };
  return {
    turns,
    refusal: `Not started: more than --max-turns ${maxTurns}. Select fewer cases or samples, or raise it.`,
  };
}

/** Carry the files, never provider history, to a cold run. */
export async function copyWorkspace(source: string, destination: string): Promise<void> {
  await mkdir(destination, { recursive: true });
  for (const name of await readdir(source)) {
    const from = join(source, name);
    const to = join(destination, name);
    const stat = await lstat(from);
    if (stat.isSymbolicLink()) throw new Error(`Cannot transfer symlink: ${from}`);
    if (stat.isDirectory()) await copyWorkspace(from, to);
    else if (stat.isFile()) await copyFile(from, to);
  }
}
