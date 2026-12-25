import { describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({
  Platform: { OS: "ios", select: (values: { ios?: unknown }) => values.ios },
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
  View: () => null,
}));
vi.mock("../ui/primitives.js", () => ({}));

const { addDeviceGuideSections } = await import("./add-device-guide.js");

function macRows(portalOrigin: string | null, publicOrigin: string | null = null) {
  const share = vi.fn();
  const sections = addDeviceGuideSections({
    mac: { portalOrigin, publicOrigin, onShareLink: share },
  });
  const rows = sections.find((section) => section.key === "mac")!.rows;
  return { rows, share };
}

describe("Add a device on the phone", () => {
  it("offers a Mac or a phone, as on the computer, with a phone's screen control pointing at a computer", () => {
    const sections = addDeviceGuideSections({
      mac: { portalOrigin: "https://opensteer.example", onShareLink: () => undefined },
    });
    expect(sections.map((section) => section.title)).toEqual(["Mac", "Phone", "Screen control"]);
    const words = sections
      .flatMap((section) =>
        section.rows.flatMap((row) => [row.label, "detail" in row ? row.detail : ""]),
      )
      .join(" ");
    expect(words).not.toMatch(/Linux|Chrome|command|Something else/u);
    // Screen control is part of a phone, never a phone of its own.
    expect(words).not.toMatch(/Agent Phone|only agents use|spare/iu);
    expect(words).toContain("Set up screen control by cable");
  });

  it("says only that the company lets nobody add one, where it doesn't", () => {
    const sections = addDeviceGuideSections({
      refused: "Not allowed by Acme.",
      mac: { portalOrigin: "https://opensteer.example", onShareLink: () => undefined },
    });
    expect(sections.flatMap(({ rows }) => rows.map(({ label }) => label))).toEqual([
      "Not allowed by Acme.",
    ]);
  });
});

it("says how to add a phone where the company takes no computer, and nothing of its screen", () => {
  const sections = addDeviceGuideSections({
    mac: {
      refused: "Not allowed by Acme.",
      portalOrigin: "https://opensteer.example",
      onShareLink: () => undefined,
    },
  });
  expect(sections.map(({ rows, title }) => [title, rows.length])).toEqual([
    ["Mac", 1],
    ["Phone", 1],
  ]);
  expect(sections[0]!.rows[0]).toMatchObject({ kind: "text", label: "Not allowed by Acme." });
});

describe("Add a device › A Mac on the phone", () => {
  it("sends the Mac app's link from the Opensteer account, then says what to do on the Mac", () => {
    const { rows, share } = macRows("https://opensteer.example");
    expect(rows.map((row) => row.label)).toEqual([
      "1. Install Opensteer on the Mac.",
      "Send me the Mac download",
      "2. Sign in with the same Opensteer account.",
      "3. Choose Add this computer there. You decide whether agents can use it.",
    ]);
    const send = rows.find((row) => row.kind === "button")!;
    if (send.kind !== "button") throw new Error("Expected the link's button");
    send.onPress();
    expect(share).toHaveBeenCalledExactlyOnceWith("https://opensteer.example/mac");
  });

  it("tells a networked Home with no Account portal to open its address, with no pairing code", () => {
    const { rows } = macRows(null, "https://home.example");
    expect(rows.some((row) => row.kind === "button")).toBe(false);
    expect(rows.map((row) => row.label)).toEqual([
      "Open https://home.example on that Mac and sign in.",
    ]);
    expect(rows.map((row) => row.label).join(" ")).not.toMatch(/pairing/iu);
  });

  it("explains that a non-networked Home without an Account portal requires an Opensteer account", () => {
    const { rows } = macRows(null, null);
    expect(rows.some((row) => row.kind === "button")).toBe(false);
    expect(rows.map((row) => row.label)).toEqual([
      "Adding another Mac requires an Opensteer account.",
    ]);
    expect(rows.map((row) => row.label).join(" ")).not.toMatch(/pairing/iu);
  });
});
