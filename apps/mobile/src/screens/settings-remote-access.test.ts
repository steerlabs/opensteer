import { remoteAccessView, type RemoteAccessFacts } from "@opensteer/client/host";
import { describe, expect, it } from "vitest";
import { remoteAccessSections } from "./settings-remote-access.js";

const facts = (mode: "connect" | "off"): RemoteAccessFacts => ({
  computerName: "Studio Mac",
  link: null,
  signedIn: true,
  status: {
    access: { accountLink: null, mode, route: null },
    accountIssuer: "https://accounts.example.com",
    executorConnected: true,
    operation: null,
  } as unknown as NonNullable<RemoteAccessFacts["status"]>,
  statusUnreadable: false,
});

describe("remote access rows on the phone", () => {
  it.each(["connect", "off"] as const)("never offer to set up a private network (%s)", (mode) => {
    const sections = remoteAccessSections(
      { computer: "Studio Mac", view: remoteAccessView(facts(mode)) },
      () => undefined,
    );
    const rows = sections.flatMap((section) => section.rows);
    expect(rows.map((row) => row.key)).not.toContain("private");
    expect(JSON.stringify(sections)).not.toMatch(/private network/iu);
  });
});
