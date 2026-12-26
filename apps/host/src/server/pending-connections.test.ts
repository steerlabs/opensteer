import { expect, it } from "vitest";
import { PendingConnections } from "./pending-connections.js";

const hold = (admission: PendingConnections, address: string, count: number) =>
  Array.from({ length: count }, () => admission.acquire(address));

it("gives each address its own share", () => {
  const admission = new PendingConnections();
  expect(hold(admission, "203.0.113.7", 8)).not.toContain(null);
  expect(admission.acquire("203.0.113.7")).toBeNull();
  // Another computer, and this one itself.
  expect(admission.acquire("198.51.100.4")).not.toBeNull();
  expect(admission.acquire("127.0.0.1")).not.toBeNull();
});

it("bounds all addresses together, and always serves this computer", () => {
  const admission = new PendingConnections();
  for (let index = 0; index < 16; index += 1) hold(admission, `203.0.113.${index}`, 8);
  expect(admission.acquire("198.51.100.4")).toBeNull();
  const local = hold(admission, "127.0.0.1", 9);
  expect(local.slice(0, 8)).not.toContain(null);
  expect(local[8]).toBeNull();
});

it("gives a place back once", () => {
  const admission = new PendingConnections();
  const [first] = hold(admission, "203.0.113.7", 8);
  first!();
  first!();
  expect(admission.acquire("203.0.113.7")).not.toBeNull();
  expect(admission.acquire("203.0.113.7")).toBeNull();
});
