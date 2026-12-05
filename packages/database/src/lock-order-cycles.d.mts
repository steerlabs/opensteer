export type RowLockMode = "KEY SHARE" | "SHARE" | "NO KEY UPDATE" | "UPDATE";

export interface LockOrderEdge {
  database: string;
  type: "edge";
  from: string;
  to: string;
  heldMode: RowLockMode;
  requestedMode: RowLockMode;
  heldKey: string;
  requestedKey: string;
  statement: string;
  previous: string;
  stack: string;
  previousStack: string;
}

export function rowLockModesConflict(held: RowLockMode, requested: RowLockMode): boolean;
export function findConflictingLockCycles(
  edges: readonly LockOrderEdge[],
): readonly (readonly LockOrderEdge[])[];
export function findConflictingApplicationLockCycles(
  edges: readonly LockOrderEdge[],
): readonly (readonly LockOrderEdge[])[];
