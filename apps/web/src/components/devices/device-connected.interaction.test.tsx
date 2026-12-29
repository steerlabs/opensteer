// @vitest-environment happy-dom
import { hostsDeployment } from "@opensteer/client/computers";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { Icon } from "../icon.js";
import { click, client, history, mount } from "../workspace/workspace.interaction.test-support.js";
import { devicesRoute } from "./device-routes.js";

const notice = () =>
  [...document.querySelectorAll<HTMLElement>(".pop-up")].find((card) =>
    card.textContent?.includes("was added"),
  ) ?? null;

it("uses the phone icon when a phone joins", async () => {
  await mount("/");
  const phone = client
    .getSnapshot()
    .machines.find((machine) => machine.phoneDisplay && !machine.selfRunnerId);
  if (!phone) throw new Error("The mock Host has no phone");
  client.recordDeviceConnectedNotice({ deviceId: phone.id, name: phone.name });
  const expected = document.createElement("div");
  expected.innerHTML = renderToStaticMarkup(<Icon name="phone" />);
  await vi.waitFor(() => {
    expect(notice()?.textContent).toContain(`${phone.name} was added`);
    expect(notice()?.textContent).not.toContain("signed in");
    expect(notice()?.querySelector("svg")?.innerHTML).toBe(
      expected.querySelector("svg")!.innerHTML,
    );
  });
});

it("says a new device joined on other devices, opens its page from View, and dismisses", async () => {
  await mount("/");
  const other = client
    .getSnapshot()
    .machines.find(
      (machine) =>
        !hostsDeployment(machine) && !machine.phoneDisplay && machine.status === "online",
    );
  if (!other) throw new Error("The mock Host has no other online computer");

  client.recordDeviceConnectedNotice({ deviceId: other.id, name: other.name });
  await vi.waitFor(() => {
    expect(notice()?.textContent ?? "").toContain(`${other.name} was added`);
  });
  // Removing a device belongs to its page, where it says what removing it does.
  expect(
    [...notice()!.querySelectorAll("button")].map(
      (action) => action.getAttribute("aria-label") ?? action.textContent?.trim(),
    ),
  ).toEqual(["View", "Close"]);

  expect(notice()!.hasAttribute("data-layout")).toBe(false);
  const dismissButton = notice()!.querySelector<HTMLButtonElement>('[aria-label="Close"]');
  await click(dismissButton!);
  await vi.waitFor(() => {
    expect(notice()).toBeNull();
  });
  expect(client.getSnapshot().deviceConnectedNotices).toEqual([]);

  client.recordDeviceConnectedNotice({ deviceId: other.id, name: other.name });
  const view = await vi.waitFor(() => {
    const link = notice()?.querySelector<HTMLButtonElement>(".pop-up__action");
    if (!link) throw new Error("No View");
    return link;
  });
  await click(view);
  await vi.waitFor(() => {
    expect(document.querySelector(".device-page__name")?.textContent).toBe(other.name);
    expect(notice()).toBeNull();
  });
  expect(client.getSnapshot().deviceConnectedNotices).toEqual([]);
});

it("waits while Add a device is open, which says a phone joined itself", async () => {
  await mount(devicesRoute);
  const add = await vi.waitFor(() => {
    const action = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (entry) => entry.textContent?.trim() === "Add",
    );
    if (!action) throw new Error("No Add a device");
    return action;
  });
  await click(add);
  const other = client.getSnapshot().machines.find((machine) => !hostsDeployment(machine))!;
  await act(async () =>
    client.recordDeviceConnectedNotice({ deviceId: other.id, name: other.name }),
  );
  expect(client.getSnapshot().deviceConnectedNotices).toContainEqual(
    expect.objectContaining({ deviceId: other.id }),
  );
  expect(notice()).toBeNull();
  const cancel = [...document.querySelectorAll<HTMLButtonElement>(".dialog button")].find(
    (entry) => entry.textContent?.trim() === "Cancel",
  )!;
  await click(cancel);
  // Devices lists it, so nothing lies over the page to say it again.
  await vi.waitFor(() => expect(client.getSnapshot().deviceConnectedNotices).toEqual([]));
  expect(notice()).toBeNull();
});

it("leaves out only this window’s changes when two edits arrive before the reply", async () => {
  const now = new Date();
  await mount("/", { now: () => now });
  const created = await client.dispatch({
    type: "connection.token.create",
    label: "Helper",
    accessMode: "auto",
    grant: { scope: "selected", resources: [], tasks: false },
    idempotencyKey: "access-create",
  });
  if (created.type !== "connection.token.create") throw new Error("Missing connection");
  const send = client.rpc["commands.dispatch"];
  const committed = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  Object.defineProperty(client.rpc, "commands.dispatch", {
    value: vi.fn(send).mockImplementationOnce(async (command) => {
      const reply = await send(command);
      committed.resolve();
      await release.promise;
      return reply;
    }),
  });
  const change = {
    type: "connection.update",
    connectionId: created.connection.id,
    expectedRevision: 1,
    grant: { scope: "selected", tasks: true, resources: [] },
    idempotencyKey: "access-here",
  } as const;
  const here = client.dispatch(change);
  await act(async () => committed.promise);
  expect(client.getSnapshot().agentAccessNotices).toHaveLength(2);
  expect(document.body.textContent).not.toContain(
    "“Helper” can now run tasks with files and commands on",
  );
  expect(document.body.textContent).not.toContain("“Helper” connected");
  // The other window writes to the same Home, without dispatching through this client.
  const elsewhere = await send({
    ...change,
    expectedRevision: 2,
    grant: { scope: "everything" },
    idempotencyKey: "access-elsewhere",
  });
  expect(elsewhere.ok).toBe(true);
  await act(async () => {
    release.resolve();
    await here;
  });
  await vi.waitFor(() =>
    expect(document.body.textContent).toContain("“Helper” can now use everything you allow"),
  );
  expect(client.getSnapshot().agentAccessNotices).toHaveLength(3);
  const close = document.querySelector<HTMLButtonElement>('.pop-up [aria-label="Close"]')!;
  await click(close);
  await vi.waitFor(() => expect(client.getSnapshot().agentAccessNotices).toHaveLength(2));
  // The sidebar names the connected agent. No notice does.
  const notices = [...document.querySelectorAll(".pop-up")].map((notice) => notice.textContent);
  expect(notices.join(" ")).not.toContain("“Helper”");
});

it("shows another agent right away and waits at most two seconds for a matching reply", async () => {
  await mount("/");
  const make = (label: string) =>
    ({
      type: "connection.token.create",
      label,
      accessMode: "auto",
      grant: { scope: "selected", resources: [], tasks: false },
      idempotencyKey: label,
    }) as const;
  const send = client.rpc["commands.dispatch"];
  const created = await send(make("Helper"));
  if (!created.ok || created.data.type !== "connection.token.create")
    throw new Error("Missing connection");
  const connectionId = created.data.connection.id;
  const reply = Promise.withResolvers<void>();
  const sent = Promise.withResolvers<void>();
  Object.defineProperty(client.rpc, "commands.dispatch", {
    value: vi.fn(send).mockImplementationOnce(async (command) => {
      sent.resolve();
      await reply.promise;
      return send(command);
    }),
  });
  const change = {
    type: "connection.update",
    connectionId,
    expectedRevision: 1,
    grant: { scope: "everything" },
    idempotencyKey: "other-window",
  } as const;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const local = client.dispatch({ ...change, idempotencyKey: "local" }).catch(() => {});
  try {
    await act(async () => {
      await sent.promise;
      await vi.advanceTimersByTimeAsync(3000);
      await send(make("Second"));
      await send(change);
    });
    expect(document.body.textContent).toContain("“Second” connected");
    expect(document.body.textContent).not.toContain("“Helper” can now use everything you allow");
    const second = client
      .getSnapshot()
      .agentAccessNotices!.find((row) => row.agentConnectionId !== connectionId)!;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
      await send({
        type: "connection.notice.dismiss",
        noticeId: second.id,
        idempotencyKey: "close-second",
      });
    });
    // This older notice about the very same agent was already here before the edit.
    expect(document.body.textContent).toContain("“Helper” connected");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(document.body.textContent).toContain("“Helper” can now use everything you allow");
  } finally {
    vi.useRealTimers();
    reply.resolve();
    await local;
  }
});

it("withdraws only this window’s notice if its reply arrives after the safety timeout", async () => {
  await mount("/");
  const send = client.rpc["commands.dispatch"];
  const release = Promise.withResolvers<void>();
  const committed = Promise.withResolvers<void>();
  Object.defineProperty(client.rpc, "commands.dispatch", {
    value: vi.fn(send).mockImplementationOnce(async (command) => {
      const result = await send(command);
      committed.resolve();
      await release.promise;
      return result;
    }),
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const local = client.dispatch({
    type: "connection.token.create",
    label: "Helper",
    accessMode: "auto",
    grant: { scope: "everything" },
    idempotencyKey: "late-reply",
  });
  try {
    await act(async () => committed.promise);
    await act(async () => vi.advanceTimersByTimeAsync(2100).then(() => undefined));
    expect(document.body.textContent).toContain("“Helper” can now use everything you allow");
    await act(async () => {
      release.resolve();
      await local;
    });
    expect(document.body.textContent).not.toContain("“Helper” can now use everything you allow");
    expect(client.getSnapshot().agentAccessNotices).toHaveLength(1);
  } finally {
    release.resolve();
    vi.useRealTimers();
  }
});

it("still shows a direct change when the Home gives no notice id", async () => {
  await mount("/");
  const send = client.rpc["commands.dispatch"];
  Object.defineProperty(client.rpc, "commands.dispatch", {
    value: vi.fn(send).mockImplementationOnce(async (command) => {
      const result = await send(command);
      if (result.ok && result.data.type === "connection.token.create")
        delete result.data.accessNoticeId;
      return result;
    }),
  });
  await client.dispatch({
    type: "connection.token.create",
    label: "Helper",
    accessMode: "auto",
    grant: { scope: "everything" },
    idempotencyKey: "access-older-home",
  });
  await vi.waitFor(() =>
    expect(document.body.textContent).toContain("“Helper” can now use everything you allow"),
  );
});

it("bounds the expiry timer with the Home clock ahead", async () => {
  const now = Date.now();
  await mount("/", { now: () => new Date(now + 3_000_000_000) });
  const timer = vi.spyOn(globalThis, "setTimeout");
  const created = await client.rpc["commands.dispatch"]({
    type: "connection.token.create",
    label: "Helper",
    accessMode: "auto",
    grant: { scope: "selected", resources: [], tasks: false },
    idempotencyKey: "access-timer",
  });
  expect(created.ok).toBe(true);
  await vi.waitFor(() =>
    expect(timer.mock.calls.some(([, ms]) => ms === 2_147_483_647)).toBe(true),
  );
});

it("opens the agent from the sentence and asks before disconnecting the named connection", async () => {
  await mount("/");
  const dispatch = vi.spyOn(client, "dispatch");
  const create = async (key: string) => {
    const result = await client.rpc["commands.dispatch"]({
      type: "connection.token.create",
      label: "Helper",
      accessMode: "auto",
      grant: { scope: "everything" },
      idempotencyKey: key,
    });
    if (!result.ok || result.data.type !== "connection.token.create")
      throw new Error("Missing connection");
    return result.data.connection.id;
  };
  const card = () =>
    vi.waitFor(() => {
      const current = [...document.querySelectorAll<HTMLElement>(".pop-up")].find((row) =>
        row.textContent?.includes("“Helper” can now use everything you allow"),
      );
      if (!current) throw new Error("Missing access notice");
      return current;
    });
  const id = await create("access-open");
  expect((await card()).dataset["layout"]).toBe("agent-access");
  await click((await card()).querySelector<HTMLButtonElement>(".pop-up__title")!);
  await vi.waitFor(() => expect(history.at(-1)?.path).toBe(`/settings/external-agents/${id}`));
  await vi.waitFor(() => expect(client.getSnapshot().agentAccessNotices).toEqual([]));
  const other = await create("access-remove");
  const ask = async () => {
    const remove = await vi.waitFor(async () => {
      const action = (await card()).querySelector<HTMLButtonElement>(".pop-up__action");
      if (!action) throw new Error("Missing Disconnect");
      return action;
    });
    expect(remove.textContent).toBe("Disconnect");
    await click(remove);
    const dialog = [...document.querySelectorAll(".dialog")].find((element) =>
      element.textContent?.includes("Disconnect “Helper”?"),
    );
    expect(dialog).toBeDefined();
    return (label: string) =>
      [...dialog!.querySelectorAll("button")].find((button) => button.textContent === label)!;
  };
  const question = await ask();
  await click(question("Cancel"));
  expect(document.body.textContent).not.toContain("Disconnect “Helper”?");
  expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "connection.revoke" }));
  expect(client.getSnapshot().agentAccessNotices).toHaveLength(1);
  const again = await ask();
  await click(again("Disconnect"));
  await vi.waitFor(() => expect(document.body.textContent).toContain("Agent disconnected"));
  expect(dispatch).toHaveBeenCalledWith(
    expect.objectContaining({ type: "connection.revoke", connectionId: other }),
  );
  expect(client.getSnapshot().agentAccessNotices).toEqual([]);
});
