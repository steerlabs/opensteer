import { expect, it } from "vitest";
import { HostedOpenSchema, HostedOpenResultSchema } from "@opensteer/protocol";
import { browserOpenInput, controllerBodies } from "./cloud-browser.js";

const person = {
  deviceSessionId: "device",
  grantId: null,
  signedInAt: "2026-01-01T00:00:00.000Z",
  expiresAt: "2026-01-02T00:00:00.000Z",
};
it("allows only a person's direct browser request to check or confirm an update", () => {
  for (const update of ["check", "follow", "a".repeat(32)]) {
    expect(HostedOpenSchema.parse({ browserId: "one", watch: false, update })).toHaveProperty(
      "update",
      update,
    );
    expect(browserOpenInput.parse({ ...person, update })).toHaveProperty("update", update);
    expect(
      controllerBodies["/open"].parse({ browser: "one", who: "person", update }),
    ).toHaveProperty("update", update);
    expect(
      HostedOpenSchema.safeParse({ browserId: "one", watch: true, tabId: "one", update }).success,
    ).toBe(false);
    expect(browserOpenInput.safeParse({ ...person, watch: true, tab: "one", update }).success).toBe(
      false,
    );
    expect(controllerBodies["/agent"].safeParse({ browser: "one", update }).success).toBe(false);
    expect(
      controllerBodies["/open"].safeParse({ browser: "one", who: "person", watch: true, update })
        .success,
    ).toBe(false);
  }
});
it("checks the page at Account but grants no frame with an update status", () => {
  const parent = "https://home.example";
  const login = { proxy: "one", username: "user", password: "example" };
  for (const update of ["check", "a".repeat(32), "follow"]) {
    const body = { browser: "one", who: "person", update };
    expect(
      HostedOpenSchema.safeParse({ browserId: "one", watch: false, parent, update }).success,
    ).toBe(false);
    expect(browserOpenInput.parse({ ...person, update, parent })).toMatchObject({ update, parent });
    expect(controllerBodies["/open"].safeParse({ ...body, parent }).success).toBe(false);
    expect(controllerBodies["/open"].safeParse({ ...body, proof: "p".repeat(43) }).success).toBe(
      false,
    );
    expect(controllerBodies["/open"].safeParse({ ...body, login }).success).toBe(
      update === "follow",
    );
  }
});
it("rejects malformed approvals and never adds an update receipt to a ticket", () => {
  for (const update of ["end", "", null, "a".repeat(31)])
    expect(browserOpenInput.safeParse({ ...person, update }).success).toBe(false);
  expect(HostedOpenResultSchema.parse({ waiting: "update", update: "busy" })).toHaveProperty(
    "update",
    "busy",
  );
  expect(
    HostedOpenResultSchema.safeParse({ url: "https://example.test", update: "opened" }).success,
  ).toBe(false);
});
