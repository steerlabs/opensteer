import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";

/*
 * The root stack while a Home is being added. What can go wrong: adding a Home over its own
 * Home's screen is taken as already being there, so the flow stays standing over it; a selection
 * published while the flow is open moves the root out from under it.
 */

const root = vi.hoisted(() => ({
  state: undefined as
    { index: number; routes: { key: string; name: string; params?: object }[] } | undefined,
  resetRoot: vi.fn(),
}));

// The real routers, without the native rendering layer, and a container that holds `root`.
vi.mock("@react-navigation/native", async () => {
  const require = createRequire(import.meta.url);
  const core = require.resolve("@react-navigation/core", {
    paths: [require.resolve("@react-navigation/native")],
  });
  const routers = await import(require.resolve("@react-navigation/routers", { paths: [core] }));
  return {
    ...routers,
    createNavigationContainerRef: () => ({
      getRootState: () => root.state,
      isReady: () => true,
      resetRoot: root.resetRoot,
    }),
  };
});

const { reconcileRootSelection, resetToDeployment } = await import("./navigation-ref.js");
const { deploymentRoot } = await import("./navigation-state.js");

afterEach(() => {
  root.state = undefined;
  vi.clearAllMocks();
});

const flowOver = (base: { key: string; name: string; params?: object }) => ({
  index: 1,
  routes: [base, { key: "add", name: "Add", params: { screen: "AddPersonal" } }],
});

describe("adding a Home", () => {
  it("ends the whole flow when it lands on the Home it was opened over", () => {
    root.state = flowOver({ key: "home", name: "Home", params: { deploymentId: "dep_one" } });
    resetToDeployment("dep_one");
    expect(root.resetRoot).toHaveBeenCalledWith(deploymentRoot("dep_one"));
  });

  it("ends the whole flow when it lands on a new Home from the list of Homes", () => {
    root.state = flowOver({ key: "list", name: "Deployments" });
    resetToDeployment("dep_new");
    expect(root.resetRoot).toHaveBeenCalledWith(deploymentRoot("dep_new"));
  });

  it("holds a selection change while the flow is open, and moves once it has closed", () => {
    const destinations = { reconciled: vi.fn(), selectionToReconcile: () => true };
    const selection = { deploymentId: "dep_two", status: "ready" };
    root.state = flowOver({ key: "home", name: "Home", params: { deploymentId: "dep_one" } });
    reconcileRootSelection({ destinations, selection });
    expect(root.resetRoot).not.toHaveBeenCalled();
    expect(destinations.reconciled).not.toHaveBeenCalled();

    root.state = { index: 0, routes: [root.state.routes[0]!] };
    reconcileRootSelection({ destinations, selection });
    expect(destinations.reconciled).toHaveBeenCalledWith("dep_two");
    expect(root.resetRoot).toHaveBeenCalledWith(deploymentRoot("dep_two"));
  });
});
