// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { MockHostClient } from "@opensteer/client/mock";
import { AddDeviceDialog } from "./add-device-dialog.js";

let shell: unknown;
vi.mock("../app-shell.js", () => ({ useOptionalShell: () => shell, useShell: () => shell }));
let root: Root | undefined;
let client: MockHostClient | undefined;
afterEach(() => {
  act(() => root?.unmount());
  client?.dispose();
  document.body.innerHTML = "";
  vi.unstubAllEnvs();
});

async function click(label: string) {
  const button = [...document.querySelectorAll("button")].find((element) =>
    element.textContent?.includes(label),
  );
  if (!button) throw new Error(`Missing ${label}`);
  await act(async () => {
    button.click();
  });
}

it.each(["https://home.connect.example", "https://home.private.example", null])(
  "uses the approved route %s before minting a Server command",
  async (route) => {
    vi.stubEnv("OPENSTEER_RUNNER_SOURCE_REVISION", "a".repeat(40));
    vi.stubEnv("OPENSTEER_RUNNER_ARTIFACT_BASE_URL", "https://releases.example");
    client = new MockHostClient({ latencyMs: 0 });
    await client.load();
    const snapshot = client.getSnapshot();
    const target = vi.fn().mockResolvedValue(
      route
        ? {
            ok: true,
            data: {
              deploymentId: snapshot.deploymentId!,
              deploymentName: "Home",
              hostInstanceId: "hst_00000000-0000-4000-8000-000000000001",
              hostUrl: route,
            },
          }
        : {
            ok: false,
            error: {
              code: "forbidden",
              message: "Turn on Remote access to add a computer.",
              reason: "personal-remote-access-off",
            },
          },
    );
    const mint = vi.fn(client.dispatch.bind(client));
    shell = {
      hostClient: {
        connection: client.connection,
        rpc: { "agentPhone.target.get": target },
        dispatch: mint,
      },
      snapshot: {
        ...snapshot,
        identityConfig: { ...snapshot.identityConfig, publicOrigin: "http://127.0.0.1:4848" },
      },
    };
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(<AddDeviceDialog homeName="Home" onClose={() => undefined} />);
    });
    await click("A Linux computer for agents");
    await click("Create connection command");
    expect(target).toHaveBeenCalledOnce();
    if (route) {
      const commands = [...document.querySelectorAll("pre")].map((element) => element.textContent);
      expect(commands).toHaveLength(2);
      for (const command of commands) {
        expect(command).toContain(`OPENSTEER_HOST_URL='${route}'`);
        expect(command).not.toContain("127.0.0.1");
      }
      expect(target.mock.invocationCallOrder[0]).toBeLessThan(mint.mock.invocationCallOrder[0]!);
    } else {
      expect(mint).not.toHaveBeenCalled();
      expect(document.body.textContent).toContain("Turn on Remote access");
      expect(document.querySelector("pre")).toBeNull();
    }
  },
);

it.each([
  ["cloud-computer", "sign in with your Opensteer account", "password"],
  ["server", "sign in with your password", "Opensteer account"],
] as const)("tells a %s Home how to sign in on another device", async (homeKind, says, never) => {
  client = new MockHostClient({ latencyMs: 0 });
  await client.load();
  const snapshot = client.getSnapshot();
  shell = {
    hostClient: client,
    snapshot: {
      ...snapshot,
      identityConfig: {
        ...snapshot.identityConfig,
        exposure: "networked",
        homeKind,
        publicOrigin: "https://home.example",
      },
    },
  };
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<AddDeviceDialog homeName="Home" onClose={() => undefined} />);
  });
  await click("Connect another way");
  const text = (container.textContent ?? "").replace(/\s+/gu, " ");
  expect(text).toContain(says);
  expect(text).not.toContain(never);
});

it("offers Mac and Phone first, nests screen/agent phone options inside Phone, and puts Linux computer and pairing code under Advanced", async () => {
  client = new MockHostClient({ latencyMs: 0 });
  await client.load();
  shell = { hostClient: client, snapshot: client.getSnapshot() };
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<AddDeviceDialog homeName="Studio Mac" onClose={() => undefined} />);
  });
  const topLevel = [
    ...container.querySelectorAll(
      ".dialog__body > .add-device__choices > .option-row .option-row__title",
    ),
  ].map((element) => element.textContent);
  expect(topLevel).toEqual(["Mac", "Phone"]);
  expect(container.textContent).not.toContain("Chrome");
  expect(container.textContent).not.toContain("Agent Phone");
  expect(container.textContent).not.toContain("Linux server");

  const advanced = container.querySelector("details.add-device__advanced");
  const advancedTitles = [...(advanced?.querySelectorAll(".option-row__title") ?? [])].map(
    (element) => element.textContent,
  );
  expect(advancedTitles).toEqual(["A Linux computer for agents", "Connect another way"]);
  expect(advanced?.hasAttribute("open")).toBe(false);

  await click("Phone");
  expect(container.textContent).toContain(
    "Get the Opensteer app on the phone and sign in with the same Opensteer account.",
  );
  const phoneAdvanced = container.querySelector("details.add-device__advanced");
  const phoneAdvancedTitles = [
    ...(phoneAdvanced?.querySelectorAll(".option-row__title") ?? []),
  ].map((element) => element.textContent);
  expect(phoneAdvancedTitles).toEqual([
    "Let agents control an iPhone’s screen",
    "A phone only agents use",
  ]);
  expect(phoneAdvanced?.textContent).not.toContain("Agent Phone");

  // Back from iPhone screen control returns to Phone.
  await click("Let agents control an iPhone’s screen");
  await click("Back");
  expect(container.textContent).toContain(
    "Get the Opensteer app on the phone and sign in with the same Opensteer account.",
  );
  await click("Back");
  expect(
    [
      ...container.querySelectorAll(
        ".dialog__body > .add-device__choices > .option-row .option-row__title",
      ),
    ].map((element) => element.textContent),
  ).toEqual(["Mac", "Phone"]);
});

async function openAddMac(portalOrigin: string | null) {
  client = new MockHostClient({ latencyMs: 0 });
  await client.load();
  const snapshot = client.getSnapshot();
  shell = {
    hostClient: client,
    snapshot: { ...snapshot, identityConfig: { ...snapshot.identityConfig, portalOrigin } },
  };
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<AddDeviceDialog homeName="Home" onClose={() => undefined} />);
  });
  await click("Mac");
  return container;
}

it("gives the way to the Mac app from the Opensteer account, opening in a new tab, with a link to copy", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const container = await openAddMac("https://opensteer.example");
  // What a person does, in order, in the words the Mac app shows: no Mac sets itself up.
  const name = client!.getSnapshot().identityConfig!.deployment.name;
  const steps = [...container.querySelectorAll(".add-device__steps > li")].map((step) =>
    (step.firstChild?.textContent ?? "").trim(),
  );
  expect(steps).toEqual([
    "Install Opensteer on the Mac.",
    "Sign in with the same Opensteer account.",
    `Open ${name} there and choose Connect. You choose what your agent can use on the Mac.`,
  ]);
  expect(container.textContent).not.toContain("sets itself up");
  const get = [...container.querySelectorAll("a")].find(
    (element) => element.textContent?.trim() === "Get Opensteer for Mac",
  );
  expect(get, "no way to get the Mac app").toBeDefined();
  expect(get!.getAttribute("href")).toBe("https://opensteer.example/mac");
  expect(get!.getAttribute("target")).toBe("_blank");
  expect(get!.getAttribute("rel")).toContain("noopener");
  await click("Copy link");
  expect(writeText).toHaveBeenCalledExactlyOnceWith("https://opensteer.example/mac");
  expect(container.textContent).toContain("Copied");
});

it("points a Home with no Opensteer account to its pairing code, with no dead link", async () => {
  const container = await openAddMac(null);
  expect(container.querySelector('a[href$="/mac"]')).toBeNull();
  expect(container.textContent).not.toContain("Copy link");
  expect(container.textContent).not.toContain("same Opensteer account");
  await click("Connect another way");
  expect(container.querySelector("h2, [id]")?.textContent ?? container.textContent).toContain(
    "Connect another way",
  );
  expect(container.textContent).toContain("Create a one-time code");
});

it("defaults Temporary off, sends ephemeral: true when checked, and retires the old token when toggled after minting", async () => {
  vi.stubEnv("OPENSTEER_RUNNER_SOURCE_REVISION", "a".repeat(40));
  vi.stubEnv("OPENSTEER_RUNNER_ARTIFACT_BASE_URL", "https://releases.example");
  client = new MockHostClient({ latencyMs: 0 });
  await client.load();
  const snapshot = client.getSnapshot();
  const target = vi.fn().mockResolvedValue({
    ok: true,
    data: {
      deploymentId: snapshot.deploymentId!,
      deploymentName: "Home",
      hostInstanceId: "hst_00000000-0000-4000-8000-000000000001",
      hostUrl: "https://home.connect.example",
    },
  });
  const dispatch = vi.fn(client.dispatch.bind(client));
  shell = {
    hostClient: {
      connection: client.connection,
      dispatch,
      refresh: client.refresh.bind(client),
      rpc: { "agentPhone.target.get": target },
    },
    snapshot,
  };
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<AddDeviceDialog homeName="Home" onClose={() => undefined} />);
  });
  await click("A Linux computer for agents");

  const checkbox = () => container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  expect(checkbox()).not.toBeNull();
  expect(checkbox().checked).toBe(false);
  expect(container.textContent).toContain(
    "Temporary: remove this computer once it has been disconnected for 10 minutes",
  );
  expect(container.textContent).toContain(
    "For a cloud machine you will shut down. A restart or a short network drop keeps it. Tasks still running there fail when it is removed.",
  );

  // Off by default: creates a permanent enrollment without ephemeral.
  await click("Create connection command");
  const firstCall = dispatch.mock.calls[0]?.[0];
  expect(firstCall).toMatchObject({ type: "runner.enrollment.createLocal" });
  expect(firstCall).not.toHaveProperty("ephemeral");
  const firstResult = await dispatch.mock.results[0]!.value;
  expect(firstResult.type).toBe("runner.enrollment.createLocal");
  const firstDocker = container.querySelector("pre")?.textContent ?? "";
  expect(firstDocker).toContain("docker run --detach --restart unless-stopped");
  expect(firstDocker).toContain("--volume opensteer-computer-");

  // Toggling on after a token exists retires the permanent token and mints an ephemeral one.
  await act(async () => {
    checkbox().click();
  });
  expect(checkbox().checked).toBe(true);
  expect(dispatch).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "runner.enrollment.retire",
      enrollmentId: firstResult.enrollmentId,
    }),
  );
  const secondCreate = dispatch.mock.calls.findLast(
    ([command]) => command.type === "runner.enrollment.createLocal",
  )?.[0];
  expect(secondCreate).toMatchObject({
    type: "runner.enrollment.createLocal",
    ephemeral: true,
  });
  expect(() => client!.connectLocalRunner(firstResult.token)).toThrow(/not waiting to connect/u);
  const pending = client.getSnapshot().machines.filter((m) => m.status === "pending");
  expect(pending).toHaveLength(1);
  expect(pending[0]?.lifecycle).toBe("temporary");
  const secondDocker = container.querySelector("pre")?.textContent ?? "";
  expect(secondDocker).toContain("docker run --detach --rm");
  expect(secondDocker).not.toContain("--restart");
  expect(secondDocker).not.toContain("--volume");
});

it("sends ephemeral: true when Temporary is checked before creating a command", async () => {
  vi.stubEnv("OPENSTEER_RUNNER_SOURCE_REVISION", "a".repeat(40));
  client = new MockHostClient({ latencyMs: 0 });
  await client.load();
  const snapshot = client.getSnapshot();
  const target = vi.fn().mockResolvedValue({
    ok: true,
    data: {
      deploymentId: snapshot.deploymentId!,
      deploymentName: "Home",
      hostInstanceId: "hst_00000000-0000-4000-8000-000000000001",
      hostUrl: "https://home.connect.example",
    },
  });
  const dispatch = vi.fn(client.dispatch.bind(client));
  shell = {
    hostClient: {
      connection: client.connection,
      dispatch,
      refresh: client.refresh.bind(client),
      rpc: { "agentPhone.target.get": target },
    },
    snapshot,
  };
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<AddDeviceDialog homeName="Home" onClose={() => undefined} />);
  });
  await click("A Linux computer for agents");
  const checkbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  await act(async () => {
    checkbox.click();
  });
  expect(dispatch).not.toHaveBeenCalled();
  await click("Create connection command");
  expect(dispatch).toHaveBeenCalledOnce();
  expect(dispatch).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "runner.enrollment.createLocal",
      ephemeral: true,
    }),
  );
  const docker = container.querySelector("pre")?.textContent ?? "";
  expect(docker).toContain("docker run --detach --rm");
  expect(docker).not.toContain("--restart");
  expect(docker).not.toContain("--volume");
});
