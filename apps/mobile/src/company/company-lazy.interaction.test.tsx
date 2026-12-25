// @vitest-environment happy-dom
import { MockHostClient } from "@opensteer/client/mock";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

/*
 * What the phone does of a company where there is none: nothing. What can go wrong: a screen that
 * every person opens loads the company's screens with it, or runs their hooks.
 */
const phone = vi.hoisted(() => ({ client: null as unknown, loaded: [] as string[] }));
vi.mock("./company-notices.js", () => {
  phone.loaded.push("notices");
  return {
    CompanyEndedNotice: () => <p>ended</p>,
    CompanyHeldNotice: () => <p>held</p>,
  };
});
vi.mock("./company-gate.js", () => {
  phone.loaded.push("gate");
  return { CompanyGate: () => <p>gate</p> };
});
vi.mock("../ui/mobile-client-context.js", () => ({ useSelectedHostClient: () => phone.client }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const { CompanyEndedNotice, CompanyGateOverlay, CompanyHeldNotice } =
  await import("./company-lazy.js");

let root: Root | undefined;
/** Draws what has arrived meanwhile, until the check holds. */
const until = (check: () => void) =>
  vi.waitFor(async () => {
    await act(async () => undefined);
    check();
  });
afterEach(() => act(() => root?.unmount()));

it("loads the company's screens only once there is a company, or a gate", async () => {
  const client = new MockHostClient({ latencyMs: 0 });
  client.connection.start();
  phone.client = client;
  const container = document.createElement("div");
  root = createRoot(container);
  const draw = (node: ReactNode) => act(async () => root!.render(node));
  const screen = (
    <>
      <CompanyGateOverlay />
      <CompanyEndedNotice hostClient={client} />
      <CompanyHeldNotice deploymentId="dep_1" hostClient={client} />
    </>
  );
  await draw(screen);
  await until(() => expect(client.connection.getSnapshot().phase).toBe("ready"));
  expect(container.innerHTML).toBe("");
  expect(phone.loaded).toEqual([]);

  // One at a time: asked for twice at once, vitest loads the real file beside the stand-in.
  await draw(<CompanyEndedNotice hostClient={client} />);
  await act(async () => client.mockCompany("waiting"));
  await until(() => expect(container.textContent).toBe("ended"));
  await draw(screen);
  await until(() => expect(container.textContent).toBe("endedheld"));
  expect(phone.loaded).toEqual(["notices"]);

  await act(async () => client.mockCompany("locked"));
  await until(() => expect(container.textContent).toContain("gate"));
  client.dispose();
});

it("keeps the company's code behind that one file", () => {
  const source = path.resolve(import.meta.dirname, "..");
  const outside = readdirSync(source, { encoding: "utf8", recursive: true })
    .filter((file) => /\.tsx?$/u.test(file) && !/\.test\.tsx?$|^company\//u.test(file))
    .flatMap((file) =>
      [
        ...readFileSync(path.join(source, file), "utf8").matchAll(
          /^(?:import|export) (?!type )[^;]*?from "([^"]*(?:client\/company|\/company\/[^"]*))";/gmu,
        ),
      ].map(([, from]) => `${file}: ${from}`),
    );
  expect(outside.sort()).toEqual([
    "app.tsx: ./company/company-lazy.js",
    "screens/new-task.tsx: ../company/company-lazy.js",
    "thread/thread-pane.tsx: ../company/company-lazy.js",
  ]);
});
