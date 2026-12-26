import { expect, it } from "vitest";
import { signInRenewalsUnderWay, trackSignInRenewal } from "./sign-in-renewal.js";

it("counts a renewal until it has ended, however it ends", async () => {
  const saved = Promise.withResolvers<string>();
  const failed = Promise.withResolvers<string>();
  const first = trackSignInRenewal(saved.promise);
  const second = trackSignInRenewal(failed.promise);
  const underWay = signInRenewalsUnderWay();
  expect(underWay).toHaveLength(2);
  saved.resolve("saved");
  failed.reject(new Error("not renewed"));
  expect(await first).toBe("saved");
  await expect(second).rejects.toThrow("not renewed");
  await Promise.all(underWay);
  expect(signInRenewalsUnderWay()).toEqual([]);
});
