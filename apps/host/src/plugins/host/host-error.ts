/**
 * Why a request to the plugin host did not produce an answer, in the terms its caller acts on:
 *
 * - `not-started`: nothing was sent; the host is unavailable or could not start. Safe to retry.
 * - `refused`: the host turned the request down before running plugin code.
 * - `interrupted`: the request was sent and no complete answer came back (the host stopped, the
 *   connection broke, or the time ran out). What it did is unknown: a write may have happened.
 * - `prepare-interrupted`: preparation ended and can be tried again from the last committed migration.
 * - `plugin`: the host ran the request and the plugin, or the host on its behalf, failed it.
 */
export type PluginHostErrorKind =
  "not-started" | "refused" | "interrupted" | "plugin" | "prepare-interrupted";

export class PluginHostError extends Error {
  override readonly name = "PluginHostError";
  readonly kind: PluginHostErrorKind;
  constructor(kind: PluginHostErrorKind, message: string, options?: ErrorOptions) {
    super(message, options);
    this.kind = kind;
  }
}

export const hostInterrupted = (detail: string, cause?: unknown) =>
  new PluginHostError(
    "interrupted",
    `${detail} The plugin may have acted on it; check current state before repeating it.`,
    cause === undefined ? undefined : { cause },
  );
