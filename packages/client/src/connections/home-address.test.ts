import { describe, expect, it } from "vitest";
import { deploymentAddressFailure } from "./home-address.js";
import { ClientOperationError } from "./operation-error.js";

describe("what adding a Home by address says when it fails", () => {
  it("asks for an app update when the Home is newer than this app", () => {
    for (const reason of ["client-too-old", "unsupported-version", "api-version-mismatch"])
      expect(
        deploymentAddressFailure(new ClientOperationError("Too old.", "blocked", { reason })),
        reason,
      ).toBe("That Opensteer is newer than this app. Update Opensteer to add it.");
  });

  it("says nothing answers when nothing does", () => {
    expect(deploymentAddressFailure(new TypeError("fetch failed"))).toBe(
      "Opensteer isn’t answering at that address.",
    );
  });

  it("keeps the address's own refusals", () => {
    expect(
      deploymentAddressFailure(
        new ClientOperationError("https", "blocked", { reason: "address-needs-https" }),
      ),
    ).toBe("That address needs https.");
  });
});
