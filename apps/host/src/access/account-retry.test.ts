import { expect, it } from "vitest";
import { AccountRequestError, AccountUnreachable } from "./account-directory-client.js";
import { AccountRetry } from "./account-retry.js";

const offline = new AccountUnreachable(new Error("offline"));
const failing = new AccountRequestError({ request: "Lease API returned HTTP 503", status: 503 });

/** The bounds of a wait of which half is random. */
function between(waitMs: number, longest: number) {
  expect(waitMs).toBeGreaterThanOrEqual(longest / 2);
  expect(waitMs).toBeLessThanOrEqual(longest);
}

it("asks an Account it cannot reach again within ten seconds, however long it was away", () => {
  const retry = new AccountRetry();
  for (const longest of [2_000, 4_000, 8_000, 10_000])
    between(retry.failed(offline).waitMs, longest);
  for (let failures = 0; failures < 5_000; failures += 1) retry.failed(offline);
  between(retry.failed(offline).waitMs, 10_000);
});

it("leaves an Account that answers with a failure alone for longer each time, up to five minutes", () => {
  const retry = new AccountRetry();
  for (const longest of [2, 4, 8, 16, 32, 64, 128, 256, 300, 300])
    between(retry.failed(failing).waitMs, longest * 1_000);
  retry.succeeded();
  between(retry.failed(failing).waitMs, 2_000);
});

it("counts an outage and a failure the Account answers with apart", () => {
  const retry = new AccountRetry();
  for (let failures = 0; failures < 100; failures += 1) retry.failed(offline);
  between(retry.failed(failing).waitMs, 2_000);
  expect(retry.failing).toBe(true);
});

it("reports an outage once, and every failure the Account answers with", () => {
  const retry = new AccountRetry();
  const reported = [offline, offline, failing, failing, offline, offline].map(
    (error) => retry.failed(error).report,
  );
  expect(reported).toEqual([true, false, true, true, true, false]);
  retry.succeeded();
  expect(retry.failing).toBe(false);
  expect(retry.failed(offline).report).toBe(true);
});
