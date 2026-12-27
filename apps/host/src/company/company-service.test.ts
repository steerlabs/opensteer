import { quietDatabase } from "@opensteer/database/test-support/quiet-database";
import { afterEach, expect, it, vi } from "vitest";
import { testHome } from "./company-home.test-support.js";

afterEach(() => void vi.useRealTimers());

function without() {
  const asked: string[] = [];
  const database = quietDatabase((statement) => void asked.push(statement));
  const home = testHome({ database, owner: "usr_1" as never });
  return { home, asked };
}

it("costs a Home without a company one look at the folder's place a minute, and nothing else", async () => {
  vi.useFakeTimers();
  const { home, asked } = without();
  const service = home.create();
  await service.load(false);
  service.start();
  await service.settled();
  const { looks } = home;
  expect(looks).toBe(1);
  // Nothing of it keeps the Home's process alive.
  const timers = vi.spyOn(globalThis, "setTimeout");
  for (let minute = 1; minute <= 3; minute += 1) {
    await vi.advanceTimersByTimeAsync(59_000);
    expect(home.looks).toBe(looks + minute - 1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(home.looks).toBe(looks + minute);
    expect(vi.getTimerCount()).toBe(1);
  }
  expect(timers.mock.results.every(({ value }) => !(value as NodeJS.Timeout).hasRef())).toBe(true);
  expect(service.state()).toBeNull();
  expect(service.closed).toBe(false);
  expect(asked).toEqual([]);
  expect(home.requests).toBe(0);
  expect(home.told).toEqual({ changed: 0, workMayStart: 0, gateClosed: 0, errors: [] });
  await service.close();
});

it("tells the person that there is no company, and an agent nothing at all", async () => {
  const { home } = without();
  await home.start();
  for (const type of ["company.leave", "company.check"] as const)
    await expect(home.command(type)).rejects.toMatchObject({
      code: "conflict",
      message: "This Opensteer doesn't belong to a company.",
    });
  await expect(home.command("company.join", { server: "http://acme.com" })).rejects.toMatchObject({
    reason: "company-address",
    message: "Enter the address of your company's server, such as opensteer.example.com.",
  });
  // An approved proposal is still an agent's: it stays the person's to do.
  const agent = { ...home.person, proposal: {} } as never;
  for (const type of ["company.join", "company.cancel", "company.leave", "company.check"] as const)
    await expect(
      home.service.command(agent, { type, idempotencyKey: "k" } as never, "canonical"),
    ).rejects.toMatchObject({ code: "not_found" });
  expect(home.requests).toBe(0);
});
