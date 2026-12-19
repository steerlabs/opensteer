import { describe, expect, it, vi } from "vitest";
import type { ComputerUseDataGrants } from "@opensteer/protocol";
import { ComputerUseBridgeError } from "./computer-use-bridge-client.js";
import { createHelperAppProvider, type HelperDataPort } from "./helper-app-provider.js";

/**
 * Every way an app the helper serves reports its readiness to this Runner, from
 * the helper's grants. Its calls reach the helper only through MCP.
 */
function port(grants: Partial<ComputerUseDataGrants> = {}): HelperDataPort {
  return {
    dataGrants: vi.fn(async (): Promise<ComputerUseDataGrants> => ({
      automation: "granted",
      calendars: "granted",
      contacts: "granted",
      "full-disk-access": "granted",
      reminders: "granted",
      ...grants,
    })),
  };
}

describe("an app the helper serves", () => {
  it("is unavailable, saying why, on a Mac without the desktop app", async () => {
    const provider = createHelperAppProvider("apple-contacts", null);
    // The Host names the computer: "Contacts needs the Opensteer desktop app on Alex's Mac."
    const sentence = "Contacts needs the Opensteer desktop app.";
    expect(await provider.inspect()).toEqual([
      { detail: sentence, operation: "search_contacts", remedy: null, state: "unavailable" },
    ]);
  });

  it("is ready once the person allowed its grant", async () => {
    const provider = createHelperAppProvider("apple-contacts", port());
    expect(await provider.inspect()).toEqual([
      { detail: "Ready to read", operation: "search_contacts", remedy: null, state: "ready" },
    ]);
  });

  it("names the grant a person has to allow, whether macOS will ask or only Settings can", async () => {
    for (const contacts of ["requestable", "denied"] as const) {
      const provider = createHelperAppProvider("apple-contacts", port({ contacts }));
      expect(await provider.inspect()).toEqual([
        {
          detail: "Reading Contacts needs macOS access to Contacts for Opensteer Apple Data.",
          operation: "search_contacts",
          remedy: "contacts",
          state: "permission-required",
        },
      ]);
    }
  });

  it("holds each operation to the grant its effect needs, as Messages' reads and sends are", async () => {
    const provider = createHelperAppProvider(
      "apple-messages",
      port({ automation: "requestable", "full-disk-access": "granted" }),
    );
    expect(await provider.inspect()).toEqual([
      { detail: "Ready to read", operation: "query_messages", remedy: null, state: "ready" },
      { detail: "Ready to read", operation: "export_attachment", remedy: null, state: "ready" },
      {
        detail: "Sending in Messages needs macOS Automation permission for Opensteer Apple Data.",
        operation: "send_message",
        remedy: "automation",
        state: "permission-required",
      },
    ]);
    const unread = createHelperAppProvider(
      "apple-messages",
      port({ "full-disk-access": "denied" }),
    );
    expect((await unread.inspect())[0]).toEqual({
      detail: "Reading Messages needs macOS Full Disk Access for Opensteer Apple Data.",
      operation: "query_messages",
      remedy: "full-disk-access",
      state: "permission-required",
    });
  });

  it("requires Contacts for Messages reads and reports the first missing grant", async () => {
    for (const contacts of ["requestable", "denied"] as const) {
      const helper = port({ contacts });
      const provider = createHelperAppProvider("apple-messages", helper);
      expect((await provider.inspect()).slice(0, 2)).toEqual(
        ["query_messages", "export_attachment"].map((operation) => ({
          detail: "Reading Contacts needs macOS access to Contacts for Opensteer Apple Data.",
          operation,
          remedy: "contacts",
          state: "permission-required",
        })),
      );
    }
    const provider = createHelperAppProvider(
      "apple-messages",
      port({ contacts: "denied", "full-disk-access": "denied" }),
    );
    expect((await provider.inspect())[0]?.remedy).toBe("full-disk-access");
  });

  it("reads a grant macOS cannot report yet as ready, since the helper settles it before acting", async () => {
    // Automation is reported only while Messages runs; a send checks it first.
    const provider = createHelperAppProvider("apple-messages", port({ automation: "unknown" }));
    expect(
      (await provider.inspect()).find((operation) => operation.operation === "send_message"),
    ).toEqual({
      detail: "Ready",
      operation: "send_message",
      remedy: null,
      state: "ready",
    });
  });

  it("is unavailable with the desktop's own words when the desktop cannot answer", async () => {
    const unreachable = port();
    vi.mocked(unreachable.dataGrants).mockRejectedValue(
      new ComputerUseBridgeError("failed", "The Opensteer desktop app is not running on this Mac."),
    );
    const provider = createHelperAppProvider("apple-contacts", unreachable);
    expect(await provider.inspect()).toEqual([
      {
        detail: "The Opensteer desktop app is not running on this Mac.",
        operation: "search_contacts",
        remedy: null,
        state: "unavailable",
      },
    ]);
  });
});
