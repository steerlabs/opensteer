import { describe, expect, it } from "vitest";
import {
  cloudComputerAdoptionCancelledError,
  cloudComputerAdoptionReplacedError,
  cloudComputerOpensteerStaysError,
  cloudComputerReasonNext,
  cloudComputerReasonSentence,
  cloudComputerSetupIssue,
  cloudComputerStepLabel,
} from "./cloud-computer-copy.js";
import {
  CloudComputerPreparationStepSchema,
  CloudComputerReasonCodeSchema,
} from "./cloud-computers.js";

describe("Cloud Computer reason codes", () => {
  it("has its own sentence where it can, and defers to the Account's where it carries details", () => {
    expect(cloudComputerReasonSentence("cloud-computer-owner-suspended")).toBe(
      "You suspended this Cloud Computer.",
    );
    for (const code of [
      "cloud-computer-operator-suspended",
      "cloud-computer-claim-failed",
      "cloud-computer-provisioning-failed",
      "cloud-computer-billing-problem",
    ] as const)
      expect(cloudComputerReasonSentence(code)).toBeNull();
    expect(cloudComputerReasonSentence(undefined)).toBeNull();
    const own = CloudComputerReasonCodeSchema.options.filter((code) =>
      cloudComputerReasonSentence(code),
    );
    expect(own.length).toBe(CloudComputerReasonCodeSchema.options.length - 4);
  });

  it("says what to do next only where there is one thing to do", () => {
    expect(cloudComputerReasonNext("cloud-computer-billing-problem")).toMatch(/Manage billing/u);
    expect(cloudComputerReasonNext("cloud-computer-deleted")).toBeNull();
  });

  it("says in one plain sentence why an Account with Opensteer elsewhere cannot buy one", () => {
    expect(
      `${cloudComputerReasonSentence("account-opensteer-exists")} ${cloudComputerReasonNext("account-opensteer-exists")}`,
    ).toBe(
      "Opensteer already runs on another computer. To move it there, open Devices and press Switch.",
    );
  });

  it("gives a customer safe explanation for provisioning failures", () => {
    expect(cloudComputerSetupIssue(cloudComputerOpensteerStaysError)).toBe(
      "Opensteer already runs on another computer of yours and stays there, unchanged. Don’t delete this Cloud Computer if you want to keep its cloud browser and files. Contact support.",
    );
    expect(cloudComputerSetupIssue(cloudComputerAdoptionReplacedError)).toBe(
      "Another computer took over Opensteer, so this Cloud Computer isn’t holding it. Don’t delete this Cloud Computer if you want to keep its cloud browser and files. Contact support.",
    );
    expect(cloudComputerSetupIssue(cloudComputerAdoptionCancelledError)).toBe(
      "Moving Opensteer to this Cloud Computer was cancelled, so it isn’t holding Opensteer. Don’t delete this Cloud Computer if you want to keep its cloud browser and files. Contact support.",
    );
    expect(
      cloudComputerSetupIssue("A bootstrap token is required to create this Cloud Computer."),
    ).toBe("Opensteer couldn’t finish setting up this Cloud Computer. Contact support.");
    expect(cloudComputerSetupIssue("The Cloud Computer DNS operation failed.")).toBe(
      "The Cloud Computer’s address isn’t ready. Try again in a moment.",
    );
    expect(cloudComputerReasonSentence("cloud-computer-bootstrap-expired")).toBe(
      "Setup took too long to finish. Try again or contact support.",
    );
  });

  it("names every preparation step", () => {
    expect(cloudComputerStepLabel("payment")).toBe("Payment confirmed");
    for (const id of CloudComputerPreparationStepSchema.shape.id.options)
      expect(cloudComputerStepLabel(id)).not.toMatch(/^cloud\./u);
  });
});
