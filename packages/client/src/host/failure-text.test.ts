import { describe, expect, it } from "vitest";
import { HostClientRequestError } from "./client.js";
import { homeFailureText, hostRequestFailureFields } from "./failure-text.js";

const refusal = (code: string, message: string, extra: { reason?: string; status?: number } = {}) =>
  new HostClientRequestError({
    code,
    message,
    status: extra.status ?? 409,
    provenance: "host",
    ...(extra.reason ? { reason: extra.reason } : {}),
  });

describe("the words a person reads for a failed call to a Home", () => {
  it("keeps the request classification without exposing its text when the app supplies words", () => {
    const fields = {
      code: "resource_exhausted",
      provenance: "host" as const,
      reason: "device-limit",
      retryable: true,
      status: 429,
    };
    expect(
      hostRequestFailureFields(new HostClientRequestError({ ...fields, message: "raw" })),
    ).toEqual(fields);
    expect(hostRequestFailureFields(new Error("local failure"))).toBeNull();
  });

  it("passes the Home's own refusal sentence through as it is", () => {
    expect(
      homeFailureText(
        refusal("conflict", "Another chat already answers in this conversation."),
        "x",
      ),
    ).toBe("Another chat already answers in this conversation.");
    expect(homeFailureText(refusal("not_found", "Task not found", { status: 404 }), "x")).toBe(
      "Task not found",
    );
  });

  it("never passes a validator's report, an internal error, or a failure that is not the Home's", () => {
    const fallback = "Something went wrong.";
    expect(
      homeFailureText(
        refusal("bad_request", "Request is invalid: access.route: Active mode needs a route", {
          reason: "invalid-request",
          status: 400,
        }),
        fallback,
      ),
    ).toBe(fallback);
    expect(
      homeFailureText(
        refusal("internal", "TypeError: x is not a function", { status: 500 }),
        fallback,
      ),
    ).toBe(fallback);
    expect(homeFailureText(new Error("ECONNRESET /Users/person/secret"), fallback)).toBe(fallback);
    expect(
      homeFailureText(
        new HostClientRequestError({
          code: "conflict",
          message: "proxy said no",
          status: 409,
          provenance: "proxy",
        }),
        fallback,
      ),
    ).toBe(fallback);
  });
});

describe("the screens' own words for a refusal they could not read", () => {
  const report = new HostClientRequestError({
    code: "bad_request",
    message: "Request is invalid: access.route: Active mode needs a route",
    provenance: "host",
    reason: "invalid-request",
    status: 400,
  });

  it("remote access never shows a validator's report", async () => {
    const { remoteAccessFailureMessage } = await import("./remote-access.js");
    expect(remoteAccessFailureMessage(report)).not.toContain("Request is invalid");
  });
});
