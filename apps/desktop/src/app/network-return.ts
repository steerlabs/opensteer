const lookEveryMs = 10_000;

/**
 * Calls `returned` each time the network is back, for as long as the app runs. Electron tells its
 * main process nothing of this, so it looks. Returns how to stop.
 */
export function watchNetworkReturn(online: () => boolean, returned: () => void): () => void {
  let wasOnline = online();
  const timer = setInterval(() => {
    const isOnline = online();
    const cameBack = isOnline && !wasOnline;
    wasOnline = isOnline;
    if (cameBack) returned();
  }, lookEveryMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
