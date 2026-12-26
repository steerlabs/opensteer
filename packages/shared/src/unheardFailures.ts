/** A failure as a service's log may keep it: its words can hold a secret, its name and place can't. */
interface UnheardFailure {
  readonly name: string;
  readonly code?: string;
  readonly at?: readonly string[];
}

/**
 * Keeps a service that others depend on running when a promise fails that nobody waited for: the
 * failure is reported, and nothing else ends with it. Returns what takes this back.
 */
export function outliveUnheardFailures(report: (failure: UnheardFailure) => void): () => void {
  const heard = (error: unknown) => {
    try {
      report(unheardFailure(error));
    } catch {
      // Whatever was thrown, and whatever became of the log, the service goes on.
    }
  };
  process.on("unhandledRejection", heard);
  return () => void process.off("unhandledRejection", heard);
}

function unheardFailure(error: unknown): UnheardFailure {
  if (!(error instanceof Error)) return { name: typeof error };
  const { code, stack } = error as { readonly code?: unknown; readonly stack?: unknown };
  // The words stand before the first place, and may have lines that look like one.
  const places = typeof stack === "string" ? stack.replace(error.message, "").split("\n") : [];
  const at = places.map((line) => line.trim()).filter((line) => line.startsWith("at "));
  return {
    name: isIdentifier(error.name) ? error.name : "Error",
    ...(isIdentifier(code) ? { code } : {}),
    ...(at.length ? { at: at.slice(0, 20) } : {}),
  };
}

function isIdentifier(value: unknown): value is string {
  return typeof value === "string" && /^[\w.-]{1,80}$/u.test(value);
}
