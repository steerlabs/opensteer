import { expect, it } from "vitest";
import { AccountRequestError, AccountUnreachable } from "./account-directory-client.js";
import { accountRetryDelay, reportsAccountFailure } from "./account-retry.js";

const offline = new AccountUnreachable(new Error("offline"));
const failing = new AccountRequestError({ request: "Lease API returned HTTP 503", status: 503 });

it("asks an Account it cannot reach again within ten seconds, however long it was away", () => {
  for (const failures of [1, 2, 3, 10, 5_000]) {
    const delay = accountRetryDelay(offline, failures);
    expect(delay).toBeGreaterThanOrEqual(1_000);
    expect(delay).toBeLessThanOrEqual(10_000);
  }
});

it("leaves an Account that answers with a failure alone for longer each time, up to five minutes", () => {
  for (const [failures, longest] of [
    [1, 2_000],
    [2, 4_000],
    [5, 32_000],
    [9, 300_000],
    [5_000, 300_000],
  ] as const) {
    const delay = accountRetryDelay(failing, failures);
    expect(delay).toBeGreaterThanOrEqual(longest / 2);
    expect(delay).toBeLessThanOrEqual(longest);
  }
});

it("reports being out of reach once, and every failure the Account answers with", () => {
  expect([1, 2, 3].map((failures) => reportsAccountFailure(offline, failures))).toEqual([
    true,
    false,
    false,
  ]);
  expect(reportsAccountFailure(failing, 3)).toBe(true);
});
