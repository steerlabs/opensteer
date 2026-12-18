import type { ReactNode } from "react";

/*
 * The gates a screen stands behind, as DOM stand-ins for a test of what the screen itself shows:
 * `vi.mock("…/deployment-gate.js", async () => (await import(…)).deploymentGate(() => host))`.
 * What the real gates say is `sheet-gate`, `deployment-gate` and `route-gate`'s tests to check.
 */
export function deploymentGate(host: () => unknown) {
  return {
    DeploymentGate: () => <section data-testid="deployment-gate" />,
    useAttachedHost: () => host(),
  };
}

export const routeGate = {
  ConnectionRouteGate: (props: { readonly missing?: string }): ReactNode => (
    <section data-testid="connection-gate">{props.missing}</section>
  ),
};

/** A Host's connection that stays as it is. */
export function heldConnection(phase: "ready" | "recovering" = "ready") {
  const state = { network: phase === "ready" ? "online" : "offline", phase, target: "computer" };
  return { getSnapshot: () => state, retry: () => undefined, subscribe: () => () => undefined };
}
