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
    onConnectSomethingElse: () => undefined,
    mac: { homeName: "Mac mini", portalOrigin, publicOrigin, onShareLink: share },
  });
  const rows = sections.find((section) => section.key === "mac")!.rows;
  return { rows, share };
}

describe("Add a device › A Mac on the phone", () => {
  it("sends the Mac app's link from the Opensteer account, then says what to do on the Mac", () => {
    const { rows, share } = macRows("https://opensteer.example");
    expect(rows.map((row) => row.label)).toEqual([
      "1. Install Opensteer on the Mac.",
      "Send me the Mac download",
      "2. Sign in with the same Opensteer account.",
      "3. Open Mac mini there and choose Connect. You choose what your agent can use on the Mac.",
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
