import { localSession } from "./use-action.js";
// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  mockCardUseRequest,
  mockPasswordSignInRequest,
  MockHostClient,
} from "@opensteer/client/mock";
import { createId } from "@opensteer/core";
import type { RequestView } from "@opensteer/client/host";
import type { PasswordSignInCard } from "@opensteer/protocol";
import { ShellContext } from "./app-shell.js";
import { CardUseRequestBody } from "./thread-card-use-action.js";
import { PasswordSignInRequestBody } from "./thread-password-sign-in-action.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  vi.useRealTimers();
  document.body.replaceChildren();
});
const account = {
  id: "00000000-0000-4000-8000-000000000001",
  revision: 3,
  username: "alex@example.com",
  host: "github.com",
  onPage: false,
  updatedAt: "2026-10-13T00:00:00.000Z",
  label: null,
};
async function mount(
  card: PasswordSignInCard = { stage: "approval", accounts: [account], permissionVersion: 6 },
  request: RequestView = {
    ...mockPasswordSignInRequest(),
    reviewedRevision: "12",
  },
  /** The Runner of the Mac this window runs on, when it is one. */
  here?: string,
  slow = false,
) {
  if (!vi.isFakeTimers())
    vi.useFakeTimers({ toFake: ["performance", "setInterval", "clearInterval"] });
  const base = new MockHostClient({ latencyMs: 0 });
  const read = vi.fn(async () => {
    if (slow) vi.advanceTimersByTime(1_000);
    return { ok: true as const, data: card };
  });
  const dispatch = vi
    .fn<MockHostClient["dispatch"]>()
    .mockResolvedValue({ type: "browser.password-sign-in.respond", status: "fulfilled" });
  const client = {
    connection: localSession.connection,
    rpc: { ...base.rpc, "browser.password-sign-in.get": read },
    dispatch,
  };
  const page = document.createElement("div");
  document.body.append(page);
  const root = createRoot(page);
  roots.push(root);
  const body =
    request.payload.kind === "browser.password-sign-in" && request.payload.credential === "card" ? (
      <CardUseRequestBody client={client} disabled={false} request={request} />
    ) : (
      <PasswordSignInRequestBody client={client} disabled={false} request={request} />
    );
  await act(async () =>
    root.render(
      here === undefined ? (
        body
      ) : (
        <ShellContext value={{ thisMachineId: here } as ShellContext}>{body}</ShellContext>
      ),
    ),
  );
  if (!slow) vi.advanceTimersByTime(1_000);
  return { page, dispatch, read, client };
}
function button(page: HTMLElement, label: string) {
  const found = [...page.querySelectorAll("button")].find((el) => el.textContent?.trim() === label);
  if (!found) throw new Error(`Missing ${label}`);
  return found;
}

describe("Which Mac's saved password a sign-in uses", () => {
  it("names the Mac whose vault it is, except on that Mac itself", async () => {
    const request = { ...mockPasswordSignInRequest(), reviewedRevision: "12" };
    if (request.payload.kind !== "browser.password-sign-in") throw new Error("Expected sign-in");
    const words = `Saved on ${request.payload.computerName}`;
    expect((await mount(undefined, request)).page.textContent).toContain(words);
    expect((await mount(undefined, request, createId("runner"))).page.textContent).toContain(words);
    expect(
      (await mount(undefined, request, request.payload.runnerId)).page.textContent,
    ).not.toContain(words);
  });
});

/*
 * A connected agent's sign-in asks the person whether or not the Mac has anything saved, so the
 * agent cannot tell which. With nothing saved, the card says so plainly and offers only Not now.
 */
describe("Nothing saved on the Mac", () => {
  const forAgent = (request: RequestView): RequestView => ({
    ...request,
    reviewedRevision: "12",
    originatingConnectionId: createId("agentConnection"),
  });
  const buttons = (page: HTMLElement) =>
    [...page.querySelectorAll("button")].map((found) => found.textContent?.trim());

  it.each([
    [
      "login",
      forAgent(mockPasswordSignInRequest()),
      { stage: "approval", accounts: [], permissionVersion: 6 } as PasswordSignInCard,
      (mac: string) => [
        `Nothing saved for github.com on ${mac}.`,
        `Add a login for github.com in Passwords on ${mac}, then ask the agent again.`,
      ],
    ],
    [
      "card",
      forAgent(mockCardUseRequest()),
      { stage: "card-approval", cards: [], permissionVersion: 7 } as PasswordSignInCard,
      (mac: string) => [
        `No saved card on ${mac}.`,
        `Add a card in Passwords on ${mac}, then ask the agent again.`,
      ],
    ],
  ] as const)(
    "says there is no saved %s on that Mac and offers only Not now",
    async (_kind, request, card, words) => {
      if (request.payload.kind !== "browser.password-sign-in") throw new Error("Expected sign-in");
      const { computerName, runnerId } = request.payload;
      const elsewhere = await mount(card, request);
      for (const line of words(computerName)) expect(elsewhere.page.textContent).toContain(line);
      expect(elsewhere.page.textContent).not.toContain(`Saved on ${computerName}`);
      expect(elsewhere.page.textContent).not.toContain("Opensteer fills your saved");
      expect(buttons(elsewhere.page)).toEqual(["Not now"]);
      await act(async () => button(elsewhere.page, "Not now").click());
      expect(elsewhere.dispatch).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          type: "browser.password-sign-in.respond",
          decision: { kind: "decline" },
        }),
      );
      const here = await mount(card, request, runnerId);
      for (const line of words("this Mac")) expect(here.page.textContent).toContain(line);
    },
  );

  it.each([
    [
      "login",
      mockPasswordSignInRequest(),
      { stage: "approval", accounts: [account], permissionVersion: 6 } as PasswordSignInCard,
    ],
    [
      "card",
      mockCardUseRequest(),
      {
        stage: "card-approval",
        permissionVersion: 7,
        cards: [
          {
            id: "00000000-0000-4000-8000-000000000002",
            revision: 1,
            brand: "Visa",
            lastFour: "4242",
            label: null,
            expiryMonth: 1,
            expiryYear: 2030,
          },
        ],
      } as PasswordSignInCard,
    ],
  ] as const)("offers Allow beside Not now when a %s is saved", async (_kind, request, card) => {
    const h = await mount(card, forAgent(request), undefined, true);
    expect(buttons(h.page)).toEqual(["Not now", "Allow"]);
    expect(h.page.textContent).not.toContain("Nothing saved");
    expect(h.page.textContent).not.toContain("No saved card");
    await act(async () => button(h.page, "Allow").click());
    expect(h.dispatch).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1_000);
    await act(async () => button(h.page, "Allow").click());
    expect(h.dispatch).toHaveBeenCalledOnce();
  });
});

describe("Passwords approval through the Host", () => {
  it.each([
    ["Allow", true],
    ["Only this time", false],
  ] as const)(
    "%s sends the exact offered account and consent without a desktop bridge",
    async (label, remember) => {
      const h = await mount();
      expect(h.read).toHaveBeenCalledTimes(1);
      expect(h.page.textContent).toContain(account.username);
      await act(async () => button(h.page, label).click());
      expect(h.dispatch).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          type: "browser.password-sign-in.respond",
          decision: {
            kind: "approve",
            loginId: account.id,
            revision: 3,
            remember,
            permissionVersion: 6,
          },
        }),
      );
    },
  );
  it("offers only one-time approval for a connected agent", async () => {
    const h = await mount(undefined, {
      ...mockPasswordSignInRequest(),
      reviewedRevision: "12",
      originatingConnectionId: createId("agentConnection"),
    });
    expect(h.page.textContent).not.toContain("from now on");
    expect(
      [...h.page.querySelectorAll("button")].map((button) => button.textContent?.trim()),
    ).toEqual(["Not now", "Allow"]);
    await act(async () => button(h.page, "Allow").click());
    expect(h.dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        decision: expect.objectContaining({ kind: "approve", remember: false }),
      }),
    );
  });

  it("requires an explicit choice among accounts", async () => {
    const h = await mount({
      stage: "approval",
      permissionVersion: 6,
      accounts: [
        account,
        { ...account, id: "00000000-0000-4000-8000-000000000002", username: "work@example.com" },
      ],
    });
    expect(button(h.page, "Allow").disabled).toBe(true);
    await act(async () =>
      h.page.querySelector<HTMLInputElement>(`input[value="${account.id}"]`)!.click(),
    );
    expect(button(h.page, "Allow").disabled).toBe(false);
  });
  it("keeps a stale revision pending and displays the refreshed chooser", async () => {
    const h = await mount();
    h.dispatch.mockResolvedValue({
      type: "browser.password-sign-in.respond",
      status: "pending",
      message: "That account changed. Choose it again.",
      card: { stage: "approval", permissionVersion: 6, accounts: [{ ...account, revision: 4 }] },
    });
    await act(async () => button(h.page, "Allow").click());
    expect(h.page.textContent).toContain("That account changed");
    await act(async () => button(h.page, "Only this time").click());
    expect(h.dispatch).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1_000);
    await act(async () => button(h.page, "Only this time").click());
    expect(h.dispatch.mock.calls[1]?.[0]).toMatchObject({
      decision: { revision: 4, remember: false },
    });
  });
  it("declines through the same command even when the authority is gone", async () => {
    const h = await mount({ stage: "gone" });
    await act(async () => button(h.page, "Not now").click());
    expect(h.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ decision: { kind: "decline" } }),
    );
    expect(h.page.textContent).not.toContain("Only this time");
  });
  it("never offers approval after expiry", async () => {
    const client = new MockHostClient({ latencyMs: 0 });

    const request = mockPasswordSignInRequest();
    if (request.payload.kind !== "browser.password-sign-in") throw new Error("Wrong request");
    request.payload.expiresAt = new Date(0).toISOString();
    const page = document.createElement("div");
    const root = createRoot(page);
    roots.push(root);
    await act(async () =>
      root.render(<PasswordSignInRequestBody client={client} disabled={false} request={request} />),
    );
    expect(page.textContent).not.toContain("Only this time");
  });
});
