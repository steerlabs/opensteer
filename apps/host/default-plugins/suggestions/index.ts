import { array, defineApp, jsonSchema, mutation, object, query, router, string } from "apps";

type Setup = "offered" | "started" | "done" | "dismissed";
type Suggestion = { id: string; title: string; detail: string; text: string };
type SuggestionRow = Suggestion & { expires_at: number | null };

const id = string({ minLength: 1 });
const item = object({
  id,
  title: string(),
  detail: string(),
  text: string(),
  expiresAt: string().optional(),
});
const setupState = jsonSchema({
  type: "string",
  enum: ["offered", "started", "done", "dismissed"],
});
const isoTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/u;

function expiration(value: string | undefined): number | null {
  if (value === undefined) return null;
  const time = isoTimestamp.test(value) ? Date.parse(value) : NaN;
  if (
    !Number.isFinite(time) ||
    new Date(value.slice(0, 10) + "T00:00:00Z").toISOString().slice(0, 10) !== value.slice(0, 10)
  ) {
    throw new Error("expiresAt must be an ISO timestamp.");
  }
  return time;
}

const get = query(
  {
    description:
      "Read Home's setup state (offered, started, done or dismissed) and its unexpired task suggestions, newest first.",
    input: object({}),
  },
  async ({ sql }) => {
    const { value: setup } = sql
      .exec<{ value: Setup }>("SELECT value FROM state WHERE key = 'setup'")
      .one();
    const rows = sql.exec<SuggestionRow>(
      "SELECT id, title, detail, text, expires_at FROM suggestions " +
        "WHERE expires_at IS NULL OR expires_at > ? ORDER BY updated_at DESC, id ASC LIMIT 12",
      Date.now(),
    );
    const items: (Suggestion & { expiresAt?: string })[] = [];
    // Leave room in the engine's 48 KB response for the call envelope.
    const encoder = new TextEncoder();
    let bytes = 0;
    for (const { expires_at, ...fields } of rows) {
      const item =
        expires_at === null ? fields : { ...fields, expiresAt: new Date(expires_at).toISOString() };
      bytes += encoder.encode(JSON.stringify(item)).byteLength + 1;
      if (bytes > 44_000) break;
      items.push(item);
    }
    return { setup, items };
  },
);

const upsert = mutation(
  {
    description:
      "Save up to 24 task suggestions for the person's Home by id: a short title, a detail line, the task text choosing it fills in, and an optional ISO expiresAt. Ids the person dismissed come back in skipped and are not saved.",
    input: object({ items: array(item) }),
  },
  async (ctx, { items }) => {
    if (items.length > 24) throw new Error("Save up to 24 suggestions per call.");
    const now = Date.now();
    const { saved, skipped, expired } = ctx.sql.transaction((tx) => {
      const saved: string[] = [];
      const skipped: string[] = [];
      for (const item of items) {
        const { id, title, detail, text } = item;
        if (id === "home-setup") {
          throw new Error('Suggestion id "home-setup" is reserved.');
        }
        if (id.length > 64 || title.length > 120 || detail.length > 200 || text.length > 4000) {
          throw new Error(
            "Suggestion limits are 64 characters for id, 120 for title, 200 for detail, and 4000 for text.",
          );
        }
        const expiresAt = expiration(item.expiresAt);
        const result = tx.exec<{ id: string }>(
          "INSERT INTO suggestions (id, title, detail, text, expires_at, updated_at) " +
            "SELECT ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM dismissed WHERE id = ?) " +
            "ON CONFLICT (id) DO UPDATE SET title = excluded.title, detail = excluded.detail, " +
            "text = excluded.text, expires_at = excluded.expires_at, updated_at = excluded.updated_at RETURNING id",
          id,
          title,
          detail,
          text,
          expiresAt,
          now,
          id,
        );
        (result.rowsWritten ? saved : skipped).push(id);
      }
      const expired = tx.exec("DELETE FROM suggestions WHERE expires_at <= ?", now).rowsWritten;
      if (saved.length) {
        tx.exec(
          "DELETE FROM suggestions WHERE id IN (SELECT id FROM suggestions ORDER BY updated_at DESC, id ASC LIMIT -1 OFFSET 24)",
        );
      }
      return { saved, skipped, expired };
    });
    if (saved.length || expired) await ctx.opensteer.changed();
    return { saved, skipped };
  },
);

const remove = mutation(
  {
    description: "Remove suggestions by id; a later upsert may save them again.",
    input: object({ ids: array(id) }),
  },
  async (ctx, { ids }) => {
    const removed = ctx.sql.transaction((tx) =>
      ids.filter((id) => tx.exec("DELETE FROM suggestions WHERE id = ?", id).rowsWritten > 0),
    );
    if (removed.length) await ctx.opensteer.changed();
    return { removed };
  },
);

const dismiss = mutation(
  {
    description:
      "Dismiss a suggestion for good, as the person does on Home: it is removed and a later upsert of its id is skipped.",
    input: object({ id }),
  },
  async (ctx, { id }) => {
    if (id.length > 64) throw new Error("Suggestion ids are limited to 64 characters.");
    ctx.sql.transaction((tx) => {
      tx.exec("DELETE FROM suggestions WHERE id = ?", id);
      tx.exec(
        "INSERT INTO dismissed (id, dismissed_at) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET dismissed_at = excluded.dismissed_at",
        id,
        Date.now(),
      );
      tx.exec(
        "DELETE FROM dismissed WHERE id IN (SELECT id FROM dismissed ORDER BY dismissed_at DESC, id ASC LIMIT -1 OFFSET 200)",
      );
    });
    await ctx.opensteer.changed();
    return { dismissed: id };
  },
);

const setSetup = mutation(
  {
    description:
      'Record where Home setup stands: started, done or dismissed; offered shows the "Set up my Home" starter again.',
    input: object({ state: setupState }),
  },
  async (ctx, { state }) => {
    const setup = String(state);
    ctx.sql.exec("UPDATE state SET value = ? WHERE key = 'setup'", setup);
    await ctx.opensteer.changed();
    return { setup };
  },
);

export default defineApp({}, { tools: router({ get, upsert, remove, dismiss, setSetup }) });
