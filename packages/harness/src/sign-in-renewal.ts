const underWay = new Set<Promise<void>>();

/**
 * Counts something that may be renewing a sign-in among the renewals under way. The provider may
 * already have retired the old one before the engine has written the new one, so it is not cut short.
 */
export function trackSignInRenewal<T>(renewal: Promise<T>): Promise<T> {
  const settled = renewal.then(
    () => undefined,
    () => undefined,
  );
  underWay.add(settled);
  void settled.then(() => underWay.delete(settled));
  return renewal;
}

/** The renewals a Runner that is stopping would cut short. */
export function signInRenewalsUnderWay(): readonly Promise<void>[] {
  return [...underWay];
}
