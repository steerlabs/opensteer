import type { ThreadId } from "@opensteer/core";
import pg from "pg";
import { expect, vi } from "vitest";
import { commitPersonalMutation } from "./personal-mutation.js";
import { describeStore } from "./store.integration.test-support.js";

describeStore("whether delegated work ended", (it) => {
  it("is asked once a commit, in one prepared statement whatever the commit touches", async ({
    storeFixture,
  }) => {
    const tasks: ThreadId[] = [];
    for (const name of ["one", "two", "three"])
      tasks.push((await storeFixture.startRunFixture(`ended-${name}`)).thread.id);
    /** What a commit that changed the work of these tasks asked of the delegations above them. */
    const asked = async (count: number) => {
      const sent = vi.spyOn(pg.Client.prototype, "query");
      try {
        await commitPersonalMutation(storeFixture.database, async (_tx, mutation) => {
          for (const id of tasks.slice(0, count)) mutation.ownWorkChanged(id);
        });
        return sent.mock.calls
          .map(([first]) => first as unknown as string | { name?: string; text?: string })
          .map((first) => (typeof first === "string" ? { name: undefined, text: first } : first))
          .filter(({ text }) => text?.includes("from delegations above"))
          .map(({ name }) => name);
      } finally {
        sent.mockRestore();
      }
    };
    // Planned anew in every commit, under the Home's one lock, it slowed hundreds of agents down.
    const one = await asked(1);
    expect(one).toEqual([expect.stringMatching(/^prepared_/u)]);
    expect(await asked(3)).toEqual(one);
  });
});
