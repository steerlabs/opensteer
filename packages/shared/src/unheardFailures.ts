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
  const heard = (error: unknown) => report(unheardFailure(error));
  process.on("unhandledRejection", heard);
  return () => void process.off("unhandledRejection", heard);
}

function unheardFailure(error: unknown): UnheardFailure {
  if (!(error instanceof Error)) return { name: typeof error };
  const { code } = error as { readonly code?: unknown };
  const at = error.stack?.split("\n").filter((line) => /^\s+at /u.test(line));
  return {
    name: error.name,
    ...(typeof code === "string" ? { code } : {}),
    ...(at?.length ? { at: at.slice(0, 20).map((line) => line.trim()) } : {}),
  };
}
