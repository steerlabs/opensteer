import { HostTransportError } from "@opensteer/client/connections";
import { HostClientRequestError } from "@opensteer/client/host";
import { expect, it, vi } from "vitest";
import { tabOpenWaits } from "./use-tab-viewer.js";

vi.mock("react-native", () => ({ Platform: { OS: "ios", select: () => undefined } }));
vi.mock("../ui/foreground.js", () => ({
  useAppForeground: () => true,
  useAppNotBackground: () => true,
}));
vi.mock("../ui/client-feedback.js", () => ({ failureWords: () => null }));

const refused = (
  code: string,
  status: number,
  extra: { reason?: string; retryable?: boolean } = {},
) => new HostClientRequestError({ code, message: "Refused.", status, ...extra });

it.each([
  ["an internal server error", refused("internal", 500)],
  ["a service outage without a retry hint", refused("unavailable", 503)],
  ["a transport deadline", new HostTransportError("timed-out")],
  [
    "a transport that knows the effect may have happened",
    new HostTransportError("unreachable", { outcomeUnknown: true }),
  ],
  [
    "an answer that never arrived",
    refused("internal", 500, { reason: "transport-timed-out", retryable: true }),
  ],
  [
    "a Host that says the outcome is unknown",
    refused("conflict", 409, { reason: "outcome-unknown" }),
  ],
  [
    "a runner going away mid-Open, outcome unknown",
    refused("runner_offline", 503, { reason: "outcome-unknown", retryable: true }),
  ],
])("reconciles the same viewer after %s", (_case, error) => {
  expect(tabOpenWaits(error)).toBe(true);
});

it.each([
  ["a runner offline", refused("runner_offline", 503, { retryable: true })],
  ["a suspended target", refused("conflict", 409, { reason: "target-suspended" })],
  [
    "a dropped transport",
    refused("unavailable", 503, { reason: "transport-disconnected", retryable: true }),
  ],
])("waits calmly and asks again for %s", (_case, error) => {
  expect(tabOpenWaits(error)).toBe(true);
});

it("recovers a cancelled viewer without a blank refusal", () => {
  expect(tabOpenWaits(new HostTransportError("cancelled"))).toBe(true);
});
