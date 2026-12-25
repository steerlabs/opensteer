/**
 * A failure in work nobody waits for ends that work, never the Home: Node's own answer to a
 * rejection without a handler is to end the process, and with it every agent and open browser of
 * the person. Tests keep Node's answer, so such a rejection still fails the build that brings it.
 */
export function surviveStrayFailures(
  log: { error(fields: { readonly err: unknown }, message: string): void },
  source: Pick<NodeJS.Process, "on"> = process,
): void {
  source.on("unhandledRejection", (reason) =>
    log.error({ err: reason }, "Work that nothing waited for failed"),
  );
}
