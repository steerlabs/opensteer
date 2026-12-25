// @vitest-environment happy-dom
import { HostClientRequestError } from "@opensteer/client/host";
import { MockHostClient, type MockCompanyScene } from "@opensteer/client/mock";
import { feedbackActions } from "@opensteer/client/feedback";
import { useHostSnapshot } from "@opensteer/client/react";
import type { OpensteerDesktopBridge } from "@opensteer/protocol/desktop";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ContinueOnMainNotice } from "../continue-on-main-notice.js";
import { PopUpProvider } from "../pop-up.js";
import { CompanyEndedNotice, CompanyHeldNotice } from "./company-notices.js";
import CompanySection from "./company-page.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let client: MockHostClient;
/** Every command this screen sent the Home, in order. */
let commands: string[];
/** Where the app is. */
let place: string;
function Place() {
  place = useLocation().pathname;
  return null;
}
let bridge: Pick<OpensteerDesktopBridge, "openAuthorizationUrl"> | null;
vi.mock("../app-shell.js", () => ({
  useShell: () => ({
    desktopBridge: bridge,
    hostClient: client,
    reportActionError: () => {},
    snapshot: useHostSnapshot(client).snapshot,
  }),
}));

let root: Root | undefined;
beforeEach(() => {
  bridge = null;
  vi.useFakeTimers({ shouldAdvanceTime: true });
});
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  client.dispose();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function show(
  node: React.ReactNode,
  scene: MockCompanyScene,
  options: { readonly at?: string; readonly away?: boolean } = {},
) {
  client = new MockHostClient({
    company: { joinMs: 1_000, ...(options.away ? { away: true } : {}) },
    latencyMs: 0,
  });
  client.mockCompany(scene);
  await client.load();
  commands = [];
  const send = client.rpc["commands.dispatch"];
  Object.defineProperty(client.rpc, "commands.dispatch", {
    value: (...sent: Parameters<typeof send>) => {
      commands.push(sent[0].type);
      return send(...sent);
    },
  });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root!.render(
      <MemoryRouter initialEntries={[options.at ?? "/settings/company"]}>
        <Place />
        {node}
      </MemoryRouter>,
    ),
  );
}
const text = () => document.body.textContent ?? "";
const button = (label: string | RegExp) => {
  const match = [...document.querySelectorAll("button")].find((entry) =>
    typeof label === "string" ? entry.textContent === label : label.test(entry.textContent ?? ""),
  );
  if (!match) throw new Error(`Missing ${String(label)} in ${text()}`);
  return match;
};
const click = (label: string | RegExp) => act(async () => button(label).click());
const pass = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
/** The tab a browser gives this page during the press. */
function tab() {
  const opened = {
    close: vi.fn(),
    closed: false,
    document: document.implementation.createHTMLDocument(),
    location: { replace: vi.fn() },
    opener: window,
  };
  const open = vi.spyOn(window, "open").mockReturnValue(opened as unknown as Window);
  return { open, opened };
}

const link = (server: string) => `/settings/company?server=${encodeURIComponent(server)}`;

it("shows a link's address in full and sends nothing until the button is pressed", async () => {
  const { open, opened } = tab();
  await show(<CompanySection />, "none", { at: link("https://opensteer.acme.example") });
  await pass(5_000);
  expect(text()).toContain("Company serverhttps://opensteer.acme.example");
  expect(document.querySelector("input")).toBeNull();
  expect(open).not.toHaveBeenCalled();
  expect(commands).toEqual([]);
  // What the company will be able to do stands before the only button.
  expect(text()).toMatch(
    /instructions, AI accounts and plugins.*limit what agents may do.*may see what goes through its.*Continue to/u,
  );

  await click("Continue to opensteer.acme.example");
  expect(commands).toEqual(["company.join"]);
  expect(opened.location.replace).toHaveBeenCalledWith(
    expect.stringMatching(/^https:\/\/opensteer\.acme\.example\/join/u),
  );
  expect(opened.opener).toBeNull();
  // The button that was pressed is gone, so the keyboard goes to what took its place.
  expect(document.activeElement?.textContent).toBe("Continue in your browser");
  await pass(4_000);
  expect(document.activeElement?.textContent).toBe("Acme");
  expect(text()).toContain("What Acme gives you");
});

it("opens nothing and asks nothing without a company and without a link to one", async () => {
  for (const at of [
    "/settings/company",
    link("https://opensteer.acme.com@evil.example"),
    link("http://opensteer.acme.com"),
    link("opensteer.acme.com"),
    `${link("https://opensteer.acme.com")}&server=https%3A%2F%2Fevil.example`,
  ]) {
    client = new MockHostClient({ latencyMs: 0 });
    await client.load();
    const asked = vi.fn();
    Object.defineProperty(client.rpc, "company.get", { value: asked });
    root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () =>
      root!.render(
        <MemoryRouter initialEntries={[at]}>
          <Place />
          <CompanySection />
        </MemoryRouter>,
      ),
    );
    expect(place, at).toBe("/settings");
    expect(text()).toBe("");
    expect(asked).not.toHaveBeenCalled();
    act(() => root!.unmount());
    client.dispose();
  }
});

it("comes back to the address with the Home's reason when the person said no there", async () => {
  tab();
  await show(<CompanySection />, "none", { at: link("https://declined.acme.example") });
  await click(/^Continue to/u);
  await pass(4_000);
  expect(document.querySelector('[role="alert"]')?.textContent).toBe(
    "You chose not to join. Nothing changed.",
  );
  expect(button(/^Continue to/u).textContent).toBe("Continue to declined.acme.example");
});

it("says where to join before anything is pressed, on another device", async () => {
  await show(<CompanySection />, "none", {
    at: link("https://opensteer.acme.example"),
    away: true,
  });
  expect(text()).toContain("Joining has to be done on Studio Mac.");
  expect(text()).not.toContain("Continue");
});

it("closes the tab it took when no company answers at the address, and says so", async () => {
  const { opened } = tab();
  await show(<CompanySection />, "none", { at: link("https://nowhere.acme.example") });
  await click(/^Continue to/u);
  expect(opened.document.body.textContent).toContain("Checking the address.");
  expect(opened.close).toHaveBeenCalledOnce();
  expect(document.querySelector('[role="alert"]')?.textContent).toBe(
    "nowhere.acme.example isn't a company's server. Check the address, then try again.",
  );
});

it("opens the company's page on the desktop only through the app", async () => {
  const { open } = tab();
  const openAuthorizationUrl = vi.fn(async () => ({ opened: true as const }));
  bridge = { openAuthorizationUrl };
  await show(<CompanySection />, "none", { at: link("https://opensteer.acme.example") });
  await click("Continue to opensteer.acme.example");
  expect(open).not.toHaveBeenCalled();
  expect(openAuthorizationUrl).toHaveBeenCalledWith({ url: expect.stringMatching(/^https:/u) });
});

it("asks before leaving, and leaves only then", async () => {
  await show(<CompanySection />, "joined");
  await click("Leave…");
  expect(client.getSnapshot().company).not.toBeNull();
  await click("Leave");
  expect(client.getSnapshot().company).toBeNull();
  expect(place).toBe("/settings");
});

it("has no Leave where the Home says it can't, and asks the server when told to", async () => {
  await show(<CompanySection />, "locked-joined");
  expect(text()).not.toContain("Leave…");
  expect(text()).toContain("only Acme can end this");
  const before = client.getSnapshot().company!.lastAnswerAt;
  await pass(5);
  await click("Check now");
  expect(client.getSnapshot().company!.lastAnswerAt).not.toBe(before);
});

it("speaks above the message box only while work waits, and goes when it does", async () => {
  await show(<CompanyHeldNotice />, "joined");
  expect(text()).toBe("");
  await act(async () => client.mockCompany("waiting"));
  expect(text()).toContain("New work is waiting for Acme");
  await click("Check now");
  expect(text()).toBe("");
});

it("says once that a company joined by choice ended, until it is put away", async () => {
  await show(
    <PopUpProvider>
      <CompanyEndedNotice />
    </PopUpProvider>,
    "ended",
  );
  expect(text()).toContain("Acme ended this computer's access.");
  await act(async () =>
    document.querySelector<HTMLElement>(`[aria-label="${feedbackActions.close}"]`)!.click(),
  );
  expect(text()).toBe("");
  expect(client.getSnapshot().company).toBeNull();
});

it("moves a chat to an account of another owner only once the person read which it is", async () => {
  await show(null, "joined");
  const [first, ...others] = client.getSnapshot().environments;
  const thread = { ...client.getSnapshot().threads[0]!, environmentId: first!.id, folder: null };
  const away = { ...first!, kind: "local" as const, connected: false, managedWorkspace: false };
  const main = { ...first!, id: "env_main", kind: "main" as const, name: "Studio Mac" };
  const snapshot = {
    ...client.getSnapshot(),
    environments: [away, main, ...others.filter(({ kind }) => kind !== "main")],
    workFollowsMainComputerAvailable: true,
  };
  vi.spyOn(client, "getSnapshot").mockReturnValue(snapshot as never);
  const sentence = (name: string) => `This chat would go on with ${name}, your company's account.`;
  const refusal = (name: string) =>
    new HostClientRequestError({
      account: `hin_${name}`,
      code: "conflict",
      message: sentence(name),
      reason: "company-account-changes",
      status: 409,
    });
  const go = vi
    .spyOn(client, "continueOnMainComputer")
    .mockRejectedValueOnce(refusal("Acme AI"))
    .mockRejectedValueOnce(refusal("Acme Two"))
    .mockResolvedValue(undefined);
  await act(async () =>
    root!.render(
      <MemoryRouter>
        <ContinueOnMainNotice runQueue={[]} thread={thread} />
      </MemoryRouter>,
    ),
  );
  expect(text()).not.toContain("would go on with");
  await click("Continue on Studio Mac");
  expect(text()).toContain(sentence("Acme AI"));
  // It is nothing that went wrong.
  expect(document.querySelector(".composer-notice--failed")).toBeNull();
  await click("Continue on Studio Mac");
  expect(text()).toContain(sentence("Acme Two"));
  await click("Continue on Studio Mac");
  expect(go.mock.calls).toEqual([
    [thread.id, undefined],
    [thread.id, "hin_Acme AI"],
    [thread.id, "hin_Acme Two"],
  ]);
});
