import { OpensteerError, type UserId } from "@opensteer/core";
import { rpcSuccess } from "@opensteer/protocol";
import {
  personalResourcePageBytes,
  personalResourceReadCeilingBytes,
  PersonalResourceDetailSchema,
  type PersonalResourceKind,
} from "@opensteer/protocol/resources";
import { z } from "zod";

export type ResourceDetail = z.infer<typeof PersonalResourceDetailSchema>;
export type ResourceData = ResourceDetail["data"];
export type ResourceInput = {
  readonly kind: PersonalResourceKind;
  readonly id?: string | undefined;
  readonly cursor?: string | undefined;
  readonly since?: string | undefined;
};
export const resourcePageMaxRows = 100;
/**
 * The models of all AI accounts are one list, often of a thousand and more. Its pages hold about
 * 1,300 ordinary models, about 40 KB compressed: each page costs a request, and a change between
 * two starts the read again. The rows and accounts only bound what one page reads from the
 * database: an account's list is at most the 1 MiB its Runner can report.
 */
export const modelListPage = { maxRows: 1_500, maxAccounts: 40, maxBytes: 512 * 1024 };

export function resourceConflict(): never {
  throw new OpensteerError({
    code: "conflict",
    message: "This resource changed. Reload its current list.",
    retryable: true,
  });
}

const resourceCursor = z.strictObject({
  ownerId: z.string(),
  revision: z.string(),
  kind: z.string(),
  id: z.string().nullable(),
  after: z.string(),
  /** The inventory these are pages of, for a kind whose inventories the Host holds. */
  state: z.string().optional(),
});

/** Where a read goes on from. A cursor of another reader or read is a conflict. */
export function readResourceCursor(ownerId: UserId, input: ResourceInput) {
  if (!input.cursor) return undefined;
  let cursor: z.infer<typeof resourceCursor>;
  try {
    cursor = resourceCursor.parse(
      JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8")),
    );
  } catch {
    throw new OpensteerError({ code: "bad_request", message: "Invalid resource cursor." });
  }
  if (cursor.ownerId !== ownerId || cursor.kind !== input.kind || cursor.id !== (input.id ?? null))
    return resourceConflict();
  return cursor;
}

const bytes = (value: z.input<typeof PersonalResourceDetailSchema>) =>
  Buffer.byteLength(JSON.stringify(rpcSuccess(value)));
export const fitsResourcePage = (
  value: z.input<typeof PersonalResourceDetailSchema>,
  maxBytes = personalResourcePageBytes,
) => bytes(value) <= maxBytes;

/** As many of `rows` as fit one page, and the cursor to the rest. */
export function resourcePage<Row extends { readonly id: string }>(
  ownerId: UserId,
  input: ResourceInput,
  revision: string,
  rows: readonly Row[],
  dataFor: (selected: Row[], complete: boolean) => ResourceData,
  options: {
    readonly maxRows?: number;
    readonly maxBytes?: number;
    readonly state?: string;
  } = {},
): ResourceDetail {
  const { maxRows = resourcePageMaxRows, maxBytes, state } = options;
  const named = state === undefined ? {} : { state };
  const limit = Math.min(rows.length, maxRows);
  const nextCursor = (after: string) =>
    Buffer.from(
      JSON.stringify({
        ownerId,
        revision,
        kind: input.kind,
        id: input.id ?? null,
        after,
        ...named,
      }),
    ).toString("base64url");
  const candidate = (count: number) => ({
    revision,
    data: dataFor(rows.slice(0, count), count === rows.length),
    next: count && count < rows.length ? nextCursor(rows[count - 1]!.id) : null,
    ...named,
  });
  let accepted = candidate(limit);
  if (fitsResourcePage(accepted, maxBytes)) return PersonalResourceDetailSchema.parse(accepted);
  let lower = 1;
  let upper = limit - 1;
  let fitting = 0;
  while (lower <= upper) {
    const middle = Math.floor((lower + upper) / 2);
    const next = candidate(middle);
    if (fitsResourcePage(next, maxBytes)) {
      fitting = middle;
      accepted = next;
      lower = middle + 1;
    } else upper = middle - 1;
  }
  // A row too large to share a page travels alone, as large as one read carries.
  if (!fitting && bytes(candidate(1)) <= personalResourceReadCeilingBytes)
    return PersonalResourceDetailSchema.parse(candidate(1));
  if (!fitting)
    throw new OpensteerError({
      code: "resource_exhausted",
      message: "This resource exceeds the detail limit.",
    });
  return PersonalResourceDetailSchema.parse(accepted);
}
