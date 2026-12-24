// @vitest-environment happy-dom
import {
  channelProviderCatalog,
  ChannelComputerSchema,
  type ChannelComputer,
  type ChannelProviderManifest,
} from "@opensteer/channel-core";
import { HostClientRequestError } from "@opensteer/client/host";
import { createId } from "@opensteer/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { ComputerChannelSetup } from "./computer-channel-setup.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
});

const provider: ChannelProviderManifest = channelProviderCatalog.find(
  ({ provider }) => provider === "imessage",
)!;
/** A Mac as `channels.get` lists it. */
const mac = (name: string, missing: ChannelComputer["missing"] = null) =>
  ChannelComputerSchema.parse({
    provider: "imessage",
    runnerId: createId("runner"),
    name,
    pluginId: "plg_messages",
    missing,
  });

function setup() {
  const dispatch = vi.fn(async () => ({ type: "channel.connection.computer.create" }) as never);
  const container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  const show = (computers: readonly ChannelComputer[]) =>
    act(async () =>
      root!.render(
        <MemoryRouter>
          <ComputerChannelSetup
            computers={computers}
            hostClient={{ dispatch } as never}
            onCancel={() => undefined}
            onCreated={() => undefined}
            provider={provider}
          />
        </MemoryRouter>,
      ),
    );
  const connect = () =>
    [...container.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Connect"))!;
  return { connect, container, dispatch, show };
}

it("asks only for the Mac, of those the Home would take, and says what comes after", async () => {
  const { connect, container, dispatch, show } = setup();
  const [mini, book] = [mac("Mac mini"), mac("MacBook Air")];
  await show([mini, mac("Studio", "off"), book]);
  const text = container.textContent ?? "";
  expect(container.querySelector("textarea")).toBeNull();
  expect(text).not.toMatch(/approval|Computers page|Devices page/u);
  expect(text).toContain("link your own iMessage account with a code, then add a chat");
  expect([...container.querySelectorAll("option")].map((option) => option.textContent)).toEqual([
    "Mac mini",
    "MacBook Air",
  ]);
  const select = container.querySelector("select")!;
  await act(async () => {
    select.value = book.runnerId;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => connect().click());
  expect(dispatch).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "channel.connection.computer.create",
      runnerId: book.runnerId,
    }),
  );
});

it("says why the Home refused in the page's words, never the Mac's", async () => {
  const { connect, container, dispatch, show } = setup();
  await show([mac("Mac mini")]);
  dispatch.mockRejectedValueOnce(
    new HostClientRequestError({
      code: "bad_request",
      message: "Messages on this Mac is not signed in to iMessage. /Users/bot/Library",
      provenance: "host",
      reason: "messages-signed-out",
      status: 400,
    }),
  );
  await act(async () => connect().click());
  await vi.waitFor(() =>
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Not set up. Messages on that Mac isn’t signed in to iMessage. Sign in there first.",
    ),
  );
  expect(connect().disabled).toBe(false);
});

it("says what is missing with the one page for it, and goes on when a Mac can do it", async () => {
  const { connect, container, dispatch, show } = setup();
  const notice = () => container.querySelector(".notice");
  const link = () => notice()?.querySelector("a");
  await show([]);
  expect(notice()?.textContent).toContain("Messages isn’t on any of your Macs yet.");
  expect(link()?.getAttribute("href")).toBe("/settings/plugins/catalog");
  expect(connect().disabled).toBe(true);

  const off = mac("Mac mini", "permissions");
  await show([off]);
  expect(notice()?.textContent).toContain("Messages is off in macOS on Mac mini.");
  expect(link()?.getAttribute("href")).toBe("/settings/plugins/installed/plg_messages");
  expect(connect().disabled).toBe(true);

  await show([{ ...off, missing: null }]);
  expect(notice()).toBeNull();
  expect(connect().disabled).toBe(false);
  await act(async () => connect().click());
  expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ runnerId: off.runnerId }));
});
