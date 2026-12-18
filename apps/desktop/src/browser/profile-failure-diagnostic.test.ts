import { SessionCdpRouterError } from "@opensteer/browser-core";
import { expect, it } from "vitest";
import { profileFailureDiagnostic } from "./profile-failure-diagnostic.js";

it("reports cause locations and filesystem codes without messages or website data", () => {
  const cause = Object.assign(new TypeError("cookie=secret https://private.test token=key"), {
    code: "EACCES",
  });
  const error = new Error("outer secret", { cause });
  const diagnostic = profileFailureDiagnostic(error);
  expect(diagnostic).toMatchObject({
    name: "Error",
    cause: {
      name: "TypeError",
      code: "EACCES",
      frames: expect.arrayContaining([
        expect.stringMatching(/profile-failure-diagnostic.test.ts:\d+:\d+/u),
      ]),
    },
  });
  expect(JSON.stringify(diagnostic)).not.toMatch(/secret|private.test|token|cookie|key/u);
  const network = Object.assign(new Error("connect ECONNREFUSED 10.0.0.5:4310"), {
    code: "ECONNREFUSED",
    address: "10.0.0.5",
    port: 4310,
  });
  const fetchFailure = profileFailureDiagnostic(new TypeError("fetch failed", { cause: network }));
  expect(fetchFailure).toMatchObject({ cause: { code: "ECONNREFUSED" } });
  expect(JSON.stringify(fetchFailure)).not.toMatch(/10\.0\.0\.5|4310/u);
});

it("bounds cyclic causes and refuses arbitrary diagnostic names and codes", () => {
  const error = Object.assign(new Error("private"), {
    name: "private-key",
    code: "ESECRET",
    cause: new Error("private"),
  });
  error.cause.cause = error;
  const diagnostic = JSON.stringify(profileFailureDiagnostic(error));
  expect(diagnostic).toContain("TruncatedCause");
  expect(diagnostic).not.toMatch(/private|ESECRET/u);
});

it("says what the CDP router refused by its code, never its message", () => {
  const refused = new SessionCdpRouterError("conflict", "Root target target-secret is taken.");
  const diagnostic = profileFailureDiagnostic(
    new Error("The tab could not open.", { cause: refused }),
  );
  expect(diagnostic).toMatchObject({
    cause: { name: "SessionCdpRouterError", code: "conflict" },
  });
  expect(JSON.stringify(diagnostic)).not.toContain("target-secret");
});
