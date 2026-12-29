type Fields = Readonly<Record<string, unknown>>;

const cookieHeaders: ReadonlySet<string> = new Set([
  "cookie",
  "cookie2",
  "set-cookie",
  "set-cookie2",
]);
/** A header's line in a block of them, with the lines that continue it. */
const cookieHeaderLines = /^(?:set-)?cookie2?[ \t]*:[^\n]*(?:\n[ \t][^\n]*)*(?:\n|$)/gimu;

/**
 * An event's parameters without the value of any cookie: a cookie keeps its name and its place,
 * a cookie header leaves, and all else stays as the browser said it. Events of other domains carry
 * what the page or the agent wrote, and stay whole.
 */
export function withoutCookieValues(method: string, parameters: Fields): Fields {
  return /^(?:Network|Fetch|Audits)\./u.test(method) ? (without(parameters) as Fields) : parameters;
}

function without(value: unknown): unknown {
  if (Array.isArray(value)) return value.filter((entry) => !namesCookieHeader(entry)).map(without);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, entry]): [string, unknown][] => {
      if (typeof entry === "string") {
        if (cookieHeaders.has(key.toLowerCase())) return [];
        if (/cookieLine$/iu.test(key)) return [[key, ""]];
        if (/headersText$/iu.test(key)) return [[key, entry.replace(cookieHeaderLines, "")]];
      }
      const next = without(entry);
      return [[key, key === "cookie" && isFields(next) ? { ...next, value: "" } : next]];
    }),
  );
}

function namesCookieHeader(entry: unknown): boolean {
  return (
    isFields(entry) && typeof entry.name === "string" && cookieHeaders.has(entry.name.toLowerCase())
  );
}

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
