import { describe, expect, it, vi } from "vitest";
import { createAuthorizationOpener } from "./oauth-browser.js";

const url = "https://accounts.example.test/authorize?state=abc&client_id=desktop";

function fixture(platform: NodeJS.Platform = "darwin") {
  const options = {
    platform,
    isDefaultProtocolClient: vi.fn(() => false),
    openExternal: vi.fn(async () => undefined),
    run: vi.fn(async () => undefined),
    showMessageBox: vi.fn(async () => ({ response: 0 })),
    writeText: vi.fn(),
  };
  return { ...options, openAuthorization: createAuthorizationOpener(options) };
}

describe("external OAuth browser", () => {
  it.each(["http", "https"])(
    "bypasses Opensteer as the default %s handler on macOS",
    async (scheme) => {
      const browser = fixture();
      browser.isDefaultProtocolClient.mockReturnValue(true);
      const target = url.replace("https", scheme);
      await browser.openAuthorization(target);
      expect(browser.isDefaultProtocolClient).toHaveBeenCalledWith(scheme);
      expect(browser.run).toHaveBeenCalledExactlyOnceWith("/usr/bin/open", [
        "-b",
        "com.apple.Safari",
        target,
      ]);
      expect(browser.openExternal).not.toHaveBeenCalled();
      expect(browser.showMessageBox).not.toHaveBeenCalled();
    },
  );

  it.each(["other", "unknown"])(
    "tries the system browser for an %s macOS handler",
    async (handler) => {
      const browser = fixture();
      if (handler === "unknown")
        browser.isDefaultProtocolClient.mockImplementation(() => {
          throw new Error("Unavailable");
        });
      await browser.openAuthorization(url);
      expect(browser.openExternal).toHaveBeenCalledExactlyOnceWith(url);
      expect(browser.run).not.toHaveBeenCalled();
    },
  );

  it("falls back to Safari if the registered browser fails", async () => {
    const browser = fixture();
    browser.openExternal.mockRejectedValue(new Error("Missing browser"));
    await browser.openAuthorization(url);
    expect(browser.run).toHaveBeenCalledExactlyOnceWith("/usr/bin/open", [
      "-b",
      "com.apple.Safari",
      url,
    ]);
    expect(browser.showMessageBox).not.toHaveBeenCalled();
  });

  it("keeps the attempt pending after copying the link on total failure", async () => {
    const browser = fixture();
    browser.openExternal.mockRejectedValue(new Error("Missing browser"));
    browser.run.mockRejectedValue(new Error("Safari unavailable"));
    await expect(browser.openAuthorization(url)).resolves.toBeUndefined();
    expect(browser.showMessageBox).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        buttons: ["Copy link", "Cancel"],
        cancelId: 1,
      }),
    );
    expect(browser.writeText).toHaveBeenCalledExactlyOnceWith(url);
  });

  it("rejects on Cancel without copying or routing back to Opensteer", async () => {
    const browser = fixture();
    browser.isDefaultProtocolClient.mockReturnValue(true);
    browser.run.mockRejectedValue(new Error("Safari unavailable"));
    browser.showMessageBox.mockResolvedValue({ response: 1 });
    await expect(browser.openAuthorization(url)).rejects.toThrow(/canceled/);
    expect(browser.showMessageBox).toHaveBeenCalledOnce();
    expect(browser.writeText).not.toHaveBeenCalled();
    expect(browser.openExternal).not.toHaveBeenCalled();
  });

  it.each(["linux", "win32"] as const)("uses only the system browser on %s", async (platform) => {
    const browser = fixture(platform);
    await browser.openAuthorization(url);
    expect(browser.openExternal).toHaveBeenCalledExactlyOnceWith(url);
    expect(browser.showMessageBox).not.toHaveBeenCalled();
    browser.openExternal.mockRejectedValue(new Error("Missing browser"));
    await browser.openAuthorization(url);
    expect(browser.writeText).toHaveBeenCalledWith(url);
    expect(browser.isDefaultProtocolClient).not.toHaveBeenCalled();
    expect(browser.run).not.toHaveBeenCalled();
  });
});
