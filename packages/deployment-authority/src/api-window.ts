/** The inclusive API window an app or Home understands. */
export interface ServedApiVersions {
  readonly minimum: number;
  readonly current: number;
}

/** Whether this tree can speak to the Host that served a descriptor. */
export type HostApiCompatibility = "client-too-old" | "compatible" | "host-too-old";

export function windowCompatibility(
  home: ServedApiVersions,
  app: ServedApiVersions,
): HostApiCompatibility {
  if (home.current < app.minimum) return "host-too-old";
  if (home.minimum > app.current) return "client-too-old";
  return "compatible";
}
