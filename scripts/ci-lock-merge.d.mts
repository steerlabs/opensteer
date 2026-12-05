import type { LockOrderEdge } from "../packages/database/src/lock-order-cycles.mjs";

export function mergeLockGraphs(files: readonly string[]): {
  edges: LockOrderEdge[];
  cycles: readonly (readonly LockOrderEdge[])[];
};
export function writeLockGraph(
  path: string,
  merged: ReturnType<typeof mergeLockGraphs>,
): void;
