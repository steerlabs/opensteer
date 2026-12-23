import { connectLivenessLifetimeMilliseconds } from "@opensteer/control-plane-protocol";

/**
 * When a Home was last heard on the Connect route it signed, and until when that still counts:
 * the one liveness the Account keeps, for a Mac's Home and a Cloud Computer's alike. Null without
 * a signed route, or where the Home has not said it is up.
 */
export function connectLastSeen(row: {
  readonly connectAccessRoute: unknown | null;
  readonly connectObservedAt: Date | null;
}): { readonly observedAt: string; readonly expiresAt: string } | null {
  if (row.connectAccessRoute === null || row.connectObservedAt === null) return null;
  return {
    observedAt: row.connectObservedAt.toISOString(),
    expiresAt: new Date(
      row.connectObservedAt.getTime() + connectLivenessLifetimeMilliseconds,
    ).toISOString(),
  };
}
