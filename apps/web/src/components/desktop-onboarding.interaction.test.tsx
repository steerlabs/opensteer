// @vitest-environment happy-dom

import { DesktopPersonalDeploymentStatusSchema } from "@opensteer/protocol/desktop";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DesktopPersonalSetup } from "./desktop-onboarding.js";

const overdue = "This is taking longer than usual. This computer may be busy.";

describe("DesktopPersonalSetup", () => {
  let container: HTMLElement;
  let root: Root;
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const show = (state: "starting" | "repair-required", step: string | null, detail?: string) =>
    act(async () =>
      root.render(
        <DesktopPersonalSetup
          actionError={null}
          computerName="Studio"
          onRetry={() => undefined}
          status={DesktopPersonalDeploymentStatusSchema.parse({
            canStart: detail !== undefined,
            components: Object.fromEntries(
              ["browser", "host", "messaging", "postgresql", "runner"].map((name) => [
                name,
                { state: "starting", version: null },
              ]),
            ),
            deploymentId: null,
            environmentId: null,
            issue: detail
              ? {
                  code: "host-unavailable",
                  component: "host",
                  detail,
                  repairAction: "open-diagnostics",
                }
              : null,
            schemaVersion: 1,
            state,
            step,
          })}
        />,
      ),
    );
  const pass = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));

  it("says that a start takes unusually long, and no longer once it failed", async () => {
    await show("starting", "preparing-database");
    await pass(20_000);
    expect(container.textContent).not.toContain(overdue);
    // The next step does not start the time again: it is the person's wait that counts.
    await show("starting", "starting-host");
    await pass(10_000);
    expect(container.textContent).toContain(overdue);

    await show("repair-required", null, "Opensteer stopped unexpectedly.");
    expect(container.textContent).not.toContain(overdue);
    await show("starting", "starting-host");
    expect(container.textContent).not.toContain(overdue);
  });

  it("does not call an upgrade of the database a busy computer", async () => {
    await show("starting", "upgrading-database");
    await pass(120_000);
    expect(container.textContent).toContain("Upgrading your private database");
    expect(container.textContent).not.toContain(overdue);
  });
});
