import { describe, expect, it } from "vitest";
import { linuxPasswordStoreSwitch } from "./secret-storage.js";

describe("linuxPasswordStoreSwitch", () => {
  it.each(["GNOME", "ubuntu:GNOME", "KDE", "X-Cinnamon", "XFCE", "Unity", "Pantheon"])(
    "leaves %s to the keyring Chromium picks",
    (desktop) => {
      expect(linuxPasswordStoreSwitch({ XDG_CURRENT_DESKTOP: desktop })).toBeNull();
    },
  );

  it.each(["LXQt", "Hyprland", "sway", "gnome", ""])(
    "asks for libsecret on %j, where Chromium would store secrets in plain text",
    (desktop) => {
      expect(linuxPasswordStoreSwitch({ XDG_CURRENT_DESKTOP: desktop })).toBe("gnome-libsecret");
    },
  );

  it("stops at the first desktop Chromium recognizes", () => {
    expect(linuxPasswordStoreSwitch({ XDG_CURRENT_DESKTOP: "LXQt:GNOME" })).toBe("gnome-libsecret");
    expect(linuxPasswordStoreSwitch({ XDG_CURRENT_DESKTOP: "Hyprland:KDE" })).toBeNull();
  });

  it("asks for libsecret with no desktop named, whatever older markers say", () => {
    expect(linuxPasswordStoreSwitch({ DESKTOP_SESSION: "gnome" })).toBe("gnome-libsecret");
  });
});
