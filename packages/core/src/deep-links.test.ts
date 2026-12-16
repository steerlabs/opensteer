import { buildMobileTabDeepLink, parseMobileTabDeepLink } from "./deep-links.js";
import { TabIdSchema } from "./ids.js";
import { describe, expect, it } from "vitest";
import {
  buildMobileDevicesDeepLink,
  buildMobileNeedsYouDeepLink,
  parseMobileDevicesDeepLink,
  parseMobileNeedsYouDeepLink,
  buildMobileThreadDeepLink,
  parseMobileOpenDeepLink,
  parseMobileSetupCode,
  parseMobileThreadDeepLink,
} from "./deep-links.js";
import { createId } from "./ids.js";

const deploymentId = createId("deployment");
const threadId = createId("thread");
const requestId = createId("request");

it("accepts the empty host iOS supplies for local navigation links", () => {
  const tabId = TabIdSchema.parse("demo/test");
  for (const [parse, link] of [
    [parseMobileNeedsYouDeepLink, buildMobileNeedsYouDeepLink(deploymentId, requestId)],
    [parseMobileDevicesDeepLink, buildMobileDevicesDeepLink(deploymentId)],
    [parseMobileThreadDeepLink, buildMobileThreadDeepLink({ deploymentId, requestId, threadId })],
    [parseMobileTabDeepLink, buildMobileTabDeepLink({ deploymentId, tabId })],
    [parseMobileOpenDeepLink, `com.opensteer.mobile:/open?d=${deploymentId}`],
  ] as const) {
    expect(parse(link)).not.toBeNull();
    expect(parse(link.replace(":/", ":///"))).toEqual(parse(link));
    expect(parse(link.replace(":/", "://other.example/"))).toBeNull();
    expect(parse(link.replace(":/", ":////"))).toBeNull();
    expect(parse(link.replace(":/", ":///") + "#approve")).toBeNull();
  }
});

describe("mobile thread deep links", () => {
  it("round-trips a Request destination", () => {
    const link = buildMobileThreadDeepLink({ deploymentId, requestId, threadId });

    expect(link).toBe(
      `com.opensteer.mobile:/deployments/${deploymentId}/threads/${threadId}?requestId=${requestId}`,
    );
    expect(parseMobileThreadDeepLink(link)).toEqual({ deploymentId, requestId, threadId });
  });

  it("round-trips a Run outcome without a Request", () => {
    const link = buildMobileThreadDeepLink({ deploymentId, requestId: null, threadId });

    expect(link).toBe(`com.opensteer.mobile:/deployments/${deploymentId}/threads/${threadId}`);
    expect(parseMobileThreadDeepLink(link)).toEqual({ deploymentId, requestId: null, threadId });
  });

  it.each([
    [
      "another application's scheme",
      `com.example.other:/deployments/${deploymentId}/threads/${threadId}`,
    ],
    [
      "an authority component",
      `com.opensteer.mobile://evil/deployments/${deploymentId}/threads/${threadId}`,
    ],
    [
      "an https origin",
      `https://opensteer.example/deployments/${deploymentId}/threads/${threadId}`,
    ],
    [
      "an unknown query parameter",
      `com.opensteer.mobile:/deployments/${deploymentId}/threads/${threadId}?host=https://evil.example`,
    ],
    [
      "a repeated Request id",
      `com.opensteer.mobile:/deployments/${deploymentId}/threads/${threadId}?requestId=${requestId}&requestId=${requestId}`,
    ],
    [
      "an unrecognised identifier shape",
      "com.opensteer.mobile:/deployments/not-a-deployment/threads/also-not",
    ],
    ["a truncated path", `com.opensteer.mobile:/deployments/${deploymentId}`],
    [
      "a deeper path",
      `com.opensteer.mobile:/deployments/${deploymentId}/threads/${threadId}/runs/x`,
    ],
    ["a fragment", `com.opensteer.mobile:/deployments/${deploymentId}/threads/${threadId}#approve`],
    ["nothing at all", ""],
  ])("refuses %s", (_label, value) => {
    expect(parseMobileThreadDeepLink(value)).toBeNull();
  });
});

describe("mobile computer links", () => {
  it("accepts only a Deployment destination", () => {
    expect(parseMobileOpenDeepLink(`com.opensteer.mobile:/open?d=${deploymentId}`)).toEqual({
      deploymentId,
    });
    expect(parseMobileOpenDeepLink(`com.opensteer.mobile:/open?d=${deploymentId}&p=apple`)).toEqual(
      {
        deploymentId,
        signInProvider: "apple",
      },
    );
    expect(
      parseMobileOpenDeepLink(`com.opensteer.mobile:/open?d=${deploymentId}&p=google`),
    ).toEqual({
      deploymentId,
      signInProvider: "google",
    });
    // An unknown or invalid provider hint is ignored without breaking the link.
    expect(
      parseMobileOpenDeepLink(`com.opensteer.mobile:/open?d=${deploymentId}&p=unknown`),
    ).toEqual({
      deploymentId,
    });
  });
  it.each([
    `com.opensteer.mobile://host/open?d=${deploymentId}`,
    `com.opensteer.mobile://user@host/open?d=${deploymentId}`,
    `com.opensteer.mobile:/open?d=${deploymentId}#x`,
    `com.opensteer.mobile:/open?d=${deploymentId}#`,
    `com.opensteer.mobile:/open?d=${deploymentId}&d=${deploymentId}`,
    `com.opensteer.mobile:/open?d=${deploymentId}&host=https://evil.example`,
    "com.opensteer.mobile:/open?d=invalid",
    "com.opensteer.mobile:/open",
    `https://example.com/open?d=${deploymentId}`,
  ])("rejects %s", (url) => expect(parseMobileOpenDeepLink(url)).toBeNull());
});

describe("codes scanned from a computer", () => {
  const portal = "https://opensteer.example";

  it("reads the Connect code only from the trusted portal", () => {
    const scanned = `${portal}/open#d=${encodeURIComponent(deploymentId)}`;

    expect(parseMobileSetupCode(scanned, portal)).toEqual({ deploymentId, kind: "open" });
    expect(parseMobileSetupCode(`${scanned}&p=apple`, portal)).toEqual({
      deploymentId,
      kind: "open",
      signInProvider: "apple",
    });
    expect(parseMobileSetupCode(`${scanned}&p=google`, portal)).toEqual({
      deploymentId,
      kind: "open",
      signInProvider: "google",
    });
    expect(parseMobileSetupCode(`${scanned}&p=bogus`, portal)).toEqual({
      deploymentId,
      kind: "open",
    });
    expect(parseMobileSetupCode(scanned, "https://other.example")).toBeNull();
    expect(parseMobileSetupCode(scanned, null)).toBeNull();
  });

  it.each([
    `https://opensteer.example/open?d=${deploymentId}`,
    `https://opensteer.example/elsewhere#d=${deploymentId}`,
    "https://opensteer.example/open#d=invalid",
    `com.opensteer.mobile:/pair?o=${encodeURIComponent("https://mac.tail2f9.ts.net")}&c=osp_${"a".repeat(43)}`,
    "a grocery list",
  ])("is not an Opensteer code: %s", (value) => {
    expect(parseMobileSetupCode(value, portal)).toBeNull();
  });
});

it("accepts only a taskless personal Needs you destination", () => {
  const link = buildMobileNeedsYouDeepLink(deploymentId);
  expect(parseMobileNeedsYouDeepLink(link)).toEqual({ deploymentId });
  const requestId = createId("request");
  const asked = buildMobileNeedsYouDeepLink(deploymentId, requestId);
  expect(asked).toBe(`${link}?requestId=${requestId}`);
  expect(parseMobileNeedsYouDeepLink(asked)).toEqual({ deploymentId, requestId });
  for (const invalid of [
    `${link}?approve=true`,
    `${link}?requestId=not-a-request`,
    `${asked}&requestId=${requestId}`,
    `${asked}&approve=true`,
    `${link}#decision`,
    `${link}/extra`,
    link.replace("needs-you", "threads"),
    link.replace(deploymentId, "unknown"),
    link.replace(":/", "://attacker.invalid/"),
  ])
    expect(parseMobileNeedsYouDeepLink(invalid)).toBeNull();
});

it("accepts only a Devices destination", () => {
  const link = buildMobileDevicesDeepLink(deploymentId);
  expect(parseMobileDevicesDeepLink(link)).toEqual({ deploymentId });
  for (const invalid of [
    `${link}?device=1`,
    `${link}#section`,
    `${link}/extra`,
    link.replace("devices", "needs-you"),
    link.replace(deploymentId, "unknown"),
    link.replace(":/", "://attacker.invalid/"),
  ])
    expect(parseMobileDevicesDeepLink(invalid)).toBeNull();
});

it("round trips a stable tab destination without route credentials or runtime IDs", () => {
  const deploymentId = createId("deployment");
  for (const value of ["a/b ?#🦊", "..", "x".repeat(512)]) {
    const tabId = TabIdSchema.parse(value);
    const link = buildMobileTabDeepLink({ deploymentId, tabId });
    expect(parseMobileTabDeepLink(link)).toEqual({ deploymentId, tabId });
    for (const suffix of ["?token=secret", "#fragment"])
      expect(parseMobileTabDeepLink(link + suffix)).toBeNull();
  }
});
