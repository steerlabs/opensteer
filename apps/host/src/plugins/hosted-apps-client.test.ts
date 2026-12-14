import { hostPublishTokenPath } from "@opensteer/control-plane-protocol";
import { expect, it, vi } from "vitest";
import { HostedAppsClient } from "./hosted-apps-client.js";

const issuer = "https://accounts.example.com";
const link = { issuer, hostCredential: `osc_${"a".repeat(43)}` };
const appId = "app_11111111-1111-4111-8111-111111111111" as Parameters<HostedAppsClient["get"]>[0];

const tokenAnswers = {
  ready: () =>
    Response.json({
      enabled: true,
      publishApiUrl: "https://publish.example-apps.com",
      hostedAppsDomain: "example-apps.com",
      token: `${"a".repeat(16)}.${"b".repeat(16)}.${"c".repeat(16)}`,
      expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      maxAppsPerAccount: 20,
      maxArchiveBytes: 50 * 1_024 * 1_024,
    }),
  off: () => Response.json({ enabled: false }),
  refused: () =>
    Response.json(
      { error: { code: "unauthorized", message: "Host credential is not active" } },
      { status: 401 },
    ),
  unreachable: () => {
    throw new TypeError("fetch failed");
  },
};

function client(options: { linked?: boolean } = {}) {
  let answer: keyof typeof tokenAnswers = "ready";
  let nowMs = Date.now();
  const log = vi.fn();
  const hostedApps = new HostedAppsClient({
    accountLink: async () => (options.linked === false ? null : link),
    fetch: (async (input: string | URL | Request) => {
      expect(String(input)).toBe(new URL(hostPublishTokenPath, issuer).href);
      return tokenAnswers[answer]();
    }) as typeof fetch,
    nowMs: () => nowMs,
    log,
  });
  return {
    hostedApps,
    log,
    answer: (next: keyof typeof tokenAnswers) => {
      answer = next;
      // Past both the negative cache and a token's refresh point.
      nowMs += 60 * 60_000;
    },
  };
}

it("names what keeps a Home from publishing: its sign-in, or Opensteer's cloud", async () => {
  expect(await client({ linked: false }).hostedApps.blocker()).toBe("signed-out");

  const home = client();
  expect(await home.hostedApps.blocker()).toBeNull();
  home.answer("refused");
  expect(await home.hostedApps.blocker()).toBe("signed-out");
  home.answer("off");
  expect(await home.hostedApps.blocker()).toBe("unavailable");
  home.answer("unreachable");
  expect(await home.hostedApps.blocker()).toBe("unavailable");
});

it("refuses a cloud call with the same reason the share view shows", async () => {
  const home = client();
  home.answer("off");
  await expect(home.hostedApps.get(appId)).rejects.toMatchObject({
    reason: "hosted-apps-unavailable",
    message: expect.stringMatching(/isn't available right now/u),
  });
  home.answer("refused");
  await expect(home.hostedApps.get(appId)).rejects.toMatchObject({
    reason: "hosted-apps-unavailable",
    message: expect.stringMatching(/Sign in/u),
  });
});

it("logs each change in the Account's answer once, not every read", async () => {
  const home = client();
  home.answer("off");
  await home.hostedApps.blocker();
  home.answer("off");
  await home.hostedApps.blocker();
  expect(home.log).toHaveBeenCalledTimes(1);
  expect(home.log).toHaveBeenLastCalledWith(expect.stringMatching(/does not offer publishing/u), {
    issuer,
  });

  home.answer("unreachable");
  await home.hostedApps.blocker();
  expect(home.log).toHaveBeenLastCalledWith(
    expect.stringMatching(/Could not reach/u),
    expect.objectContaining({ err: expect.any(TypeError) }),
  );
  home.answer("ready");
  await home.hostedApps.blocker();
  expect(home.log).toHaveBeenCalledTimes(3);
});

it("counts contact as lost only when the Account refused or stopped publishing", async () => {
  expect(await client({ linked: false }).hostedApps.contactLost()).toBe(true);
  const home = client();
  for (const [answer, lost] of [
    ["ready", false],
    ["unreachable", false],
    ["refused", true],
    ["off", true],
  ] as const) {
    home.answer(answer);
    expect(await home.hostedApps.contactLost()).toBe(lost);
  }
});
