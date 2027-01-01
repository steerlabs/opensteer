import { describe, expect, it } from "vitest";
import { LinuxWorkspaceSchema } from "./cloud-computers.js";
import { sharedFolderWarning, workersView } from "./index.js";

describe("shared folder observation", () => {
  const since = "2026-12-29T04:30:00.000Z";
  const workspace = {
    revision: 1,
    state: "running",
    alwaysOn: false,
    keys: [],
    activeWorkers: 0,
    workerLimit: 2,
  };
  const read = (sharedFolder: unknown) =>
    LinuxWorkspaceSchema.parse({ ...workspace, sharedFolder }).sharedFolder;

  it.each(["stopped", "down", "silent"])("keeps only the state and onset for %s", (state) => {
    expect(read({ state, since, why: "difference", saved: "yes", file: "private" })).toEqual({
      state,
      since,
    });
  });

  it("distinguishes verified recovery from missing or unrecognised evidence", () => {
    expect(read(null)).toBeNull();
    expect(LinuxWorkspaceSchema.parse(workspace).sharedFolder).toBeUndefined();
    for (const invalid of [
      { state: "running", since },
      { state: "stopped" },
      { state: "stopped", since: "yesterday" },
      { state: "down", since: "2026-12-29T04:30:00Z" },
      { state: "silent", since: "2026-12-29T04:30:00.000+01:00" },
    ]) {
      expect(read(invalid)).toBeUndefined();
    }
  });

  it("warns before turning off extra computers only when saving is known to have stopped", () => {
    const warning = (state: string) =>
      workersView(
        LinuxWorkspaceSchema.parse({
          ...workspace,
          activeWorkers: 1,
          workerAccess: { revision: 1, limit: 2 },
          sharedFolder: { state, since },
        }),
      )?.warning;
    expect(warning("stopped")).toContain("only copy of recent work");
    for (const state of ["silent", "down"]) {
      expect(warning(state)).toBe("The commands running there now stop. You lose their results.");
    }
  });

  it("reserves the confirmed stop warning for a mark", () => {
    expect(sharedFolderWarning({ state: "stopped", since })).toBe(
      "Saving in ~/projects has stopped and won't resume on its own. This stop doesn't undo saves confirmed by your main computer. An extra computer may hold the only copy of recent work. It could shut down soon. Leave everything as it is. Don't shut down, restart or resize your computer. We'll look at your files first.",
    );
    expect(sharedFolderWarning({ state: "down", since })).toContain("isn’t running");
    expect(sharedFolderWarning({ state: "silent", since })).toContain("isn’t answering");
    expect(sharedFolderWarning(null)).toBeNull();
    expect(sharedFolderWarning(undefined)).toBeNull();
  });
});
