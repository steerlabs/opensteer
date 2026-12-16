// @vitest-environment happy-dom
import { beforeEach, expect, it } from "vitest";
import { addThisMacWish, forgetAddThisMac, rememberAddThisMac } from "./add-this-mac.js";
const ada = { issuer: "https://accounts.opensteer.test", subject: "acct_a" };
const bea = { issuer: "https://accounts.opensteer.test", subject: "acct_b" };

beforeEach(() => {
  localStorage.clear();
  forgetAddThisMac();
});

it("keeps the pending destination only for the account that selected it", () => {
  rememberAddThisMac({ deploymentId: "dep_cloud", ...ada });
  expect(addThisMacWish(ada)).toMatchObject({ deploymentId: "dep_cloud" });
  expect(addThisMacWish(bea)).toBeNull();
  expect(addThisMacWish(null)).toBeNull();
  forgetAddThisMac();
  expect(addThisMacWish(ada)).toBeNull();
});
