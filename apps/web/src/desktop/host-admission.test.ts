import { expect, it } from "vitest";

import { HostAdmission } from "./host-admission.js";

it("refuses a request as a dropped connection does until main has attached the Host", async () => {
  const admission = new HostAdmission();
  expect(() => admission.assertAdmitted()).toThrow(
    expect.objectContaining({ code: "unreachable" }),
  );
  admission.admit({ currentApiVersion: 3 });
  expect(() => admission.assertAdmitted()).not.toThrow();
  await expect(admission.admitted).resolves.toEqual({ currentApiVersion: 3 });
});
