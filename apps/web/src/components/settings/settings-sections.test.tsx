// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { HostClient } from "@opensteer/client/host";
import { AppErrorBoundary } from "../app-error-boundary.js";
import SettingsSections from "./settings-sections.js";

vi.mock("../company/company-page.js", () => {
  throw new Error("The page file is unavailable");
});
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("keeps Settings usable when the company page fails to load", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <AppErrorBoundary>
          <SettingsSections
            hostClient={{} as HostClient}
            section="company"
            view={{
              deployment: null,
              facts: { desktop: false, onThisComputer: false, remote: false },
              kind: "personal",
              machineOwner: true,
              name: "Opensteer",
            }}
          />
        </AppErrorBoundary>,
      );
    });
    await vi.waitFor(() => expect(container.textContent).toContain("This section couldn’t load"));
    expect(container.textContent).not.toContain("Something went wrong");
    expect(container.querySelector("h1")?.textContent).toBe("Company");
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  }
});
