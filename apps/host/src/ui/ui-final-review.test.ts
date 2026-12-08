import { expect, it } from "vitest";
import { behind, type UiRelease } from "./ui-updates.js";

/**
 * Final review. `UiBuild.behind` (packages/protocol/src/ui-builds.ts) and the design document say
 * a build is behind when it was made from another upstream revision than the Home's "or one it
 * could not tell". A Home that cannot tell its own revision (`hostSourceRevision()` is null with
 * no release revision and no Git) compares null with null and calls an unstamped build current,
 * so Settings offers no Update for it.
 */
it("calls a build of an unknown revision behind on a Home that cannot tell its own", () => {
  const release: UiRelease = {
    hostApiVersion: 1,
    minimumHostApiVersion: 1,
    interfaceEpoch: 1,
    sourceRevision: null,
  };
  expect(behind({ sourceRevision: null }, release)).toBe(true);
});
