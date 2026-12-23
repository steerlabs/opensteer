import { expect, it, vi } from "vitest";
import type { DeploymentAccessDeployment } from "@opensteer/protocol/desktop";
import { ComputerFactsStore, type ComputerFacts } from "./computer-facts.js";

const computer = (id: string, origin = `https://${id}.example.test`) =>
  ({ id, canonicalOrigin: origin }) as DeploymentAccessDeployment;
const said = (homeName: string): ComputerFacts => ({ homeName });

function deferred() {
  let resolve!: (facts: ComputerFacts) => void;
  const promise = new Promise<ComputerFacts>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

it("shares a read already under way, keeps what an unreachable computer said last and drops removed ones", async () => {
  const read = vi.fn(async (row: DeploymentAccessDeployment) =>
    said(row.id === "a" ? "One" : "Two"),
  );
  const store = new ComputerFactsStore(read);
  const changed = vi.fn();
  store.subscribe(changed);
  const both = [computer("a"), computer("b")];

  const first = store.refresh(both);
  expect(store.refresh([...both].reverse())).toBe(first);
  await first;
  expect(read).toHaveBeenCalledTimes(2);
  expect(changed).toHaveBeenCalledOnce();
  expect(store.getSnapshot().get("b")?.homeName).toBe("Two");

  read.mockImplementation(async (row) => {
    if (row.id === "b") throw new Error("asleep");
    return said("Five");
  });
  await store.refresh(both);
  expect(store.getSnapshot().get("a")?.homeName).toBe("Five");
  expect(store.getSnapshot().get("b")?.homeName).toBe("Two");

  await store.refresh([computer("a")]);
  expect([...store.getSnapshot().keys()]).toEqual(["a"]);
});

it("a read of a set that changed while it ran never overwrites the newer one, even back to the same set", async () => {
  const first = deferred();
  const moved = deferred();
  const again = deferred();
  const read = vi
    .fn<(row: DeploymentAccessDeployment) => Promise<ComputerFacts>>()
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(moved.promise)
    .mockReturnValueOnce(again.promise);
  const store = new ComputerFactsStore(read);
  const a = [computer("a")];
  const reads = [
    store.refresh(a),
    store.refresh([computer("a", "https://moved.example.test")]),
    store.refresh(a),
  ];
  again.resolve(said("Three"));
  moved.resolve(said("Two"));
  first.resolve(said("One"));
  await Promise.all(reads);
  expect(read).toHaveBeenCalledTimes(3);
  expect(store.getSnapshot().get("a")?.homeName).toBe("Three");
});
