import { describe, expect, it } from "vitest";
import {
  accountPathWithUnderstanding,
  accountUnderstandings,
  accountUnderstands,
  accountUnderstandsParameter,
  declareAccountUnderstanding,
  ownerEmailUnderstanding,
} from "./understands.js";

describe("account understands query parameter", () => {
  it("declares every understanding on the URL without duplicating existing ones", () => {
    const url = declareAccountUnderstanding(
      new URL("https://accounts.opensteer.test/v1/account/deployments?understands=stale&other=1"),
    );
    expect(url.searchParams.get("other")).toBe("1");
    expect(url.searchParams.getAll(accountUnderstandsParameter)).toEqual([
      ...accountUnderstandings,
    ]);
    expect(accountPathWithUnderstanding("/v1/account/deployments?other=1")).toBe(
      "/v1/account/deployments?other=1&understands=canonical-personal&understands=one-opensteer",
    );
  });

  it("reads declared understandings and ignores unknown names", () => {
    expect(accountUnderstands("/v1/account/deployments", "canonical-personal")).toBe(false);
    expect(accountUnderstands("/v1/account/deployments", "one-opensteer")).toBe(false);
    expect(
      accountUnderstands(
        "/v1/account/deployments?understands=unknown-future&understands=one-opensteer",
        "one-opensteer",
      ),
    ).toBe(true);
    expect(
      accountUnderstands(
        "/v1/account/deployments?understands=unknown-future&understands=one-opensteer",
        "canonical-personal",
      ),
    ).toBe(false);
  });

  it("declares owner-email only where a Host reads its owner's profile", () => {
    expect(accountUnderstandings).not.toContain(ownerEmailUnderstanding);
    expect(
      accountUnderstands(
        `/v1/host/owner-profile?understands=${ownerEmailUnderstanding}`,
        "owner-email",
      ),
    ).toBe(true);
    expect(accountUnderstands("/v1/host/owner-profile", "owner-email")).toBe(false);
  });
});
