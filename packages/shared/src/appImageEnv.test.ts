import { describe, expect, it } from "vitest";
import { stripAppImageRuntimeEnv } from "./appImageEnv.js";

const appDir = "/tmp/.mount_OpensteerAbc123";

describe("stripAppImageRuntimeEnv", () => {
  it("returns an environment outside an AppImage unchanged, as the same object", () => {
    const env = { PATH: "/opt/homebrew/bin:/usr/bin:/bin", LD_LIBRARY_PATH: "/opt/lib" };
    expect(stripAppImageRuntimeEnv(env)).toBe(env);
  });

  it("removes the runtime's own variables as undefined, so a spawn does not copy them back", () => {
    const stripped = stripAppImageRuntimeEnv({
      APPIMAGE: "/home/zoe/Opensteer.AppImage",
      APPDIR: appDir,
      ARGV0: "Opensteer.AppImage",
      OWD: "/home/zoe",
      HOME: "/home/zoe",
    });
    expect(stripped).toEqual({
      APPIMAGE: undefined,
      APPDIR: undefined,
      ARGV0: undefined,
      OWD: undefined,
      HOME: "/home/zoe",
    });
    expect(Object.keys(stripped)).toContain("APPDIR");
  });

  it("drops only search-path entries inside the mount", () => {
    const stripped = stripAppImageRuntimeEnv({
      APPDIR: appDir,
      PATH: `${appDir}:${appDir}/usr/bin:/home/zoe/.local/bin:/usr/bin:/bin`,
      LD_LIBRARY_PATH: `${appDir}/usr/lib;/opt/cuda/lib64:${appDir}/lib`,
      XDG_DATA_DIRS: `${appDir}/usr/share:/usr/local/share:/usr/share`,
      GSETTINGS_SCHEMA_DIR: `${appDir}/usr/share/glib-2.0/schemas`,
    });
    expect(stripped.PATH).toBe("/home/zoe/.local/bin:/usr/bin:/bin");
    expect(stripped.LD_LIBRARY_PATH).toBe("/opt/cuda/lib64");
    expect(stripped.XDG_DATA_DIRS).toBe("/usr/local/share:/usr/share");
    expect(stripped.GSETTINGS_SCHEMA_DIR).toBeUndefined();
  });

  it("keeps entries that only share a prefix with the mount, or that climb out of it", () => {
    const stripped = stripAppImageRuntimeEnv({
      APPDIR: appDir,
      PATH: `${appDir}-other/bin:${appDir}/../bin:${appDir}/./usr/bin`,
    });
    expect(stripped.PATH).toBe(`${appDir}-other/bin:${appDir}/../bin`);
  });

  it("keeps a lone current-directory entry meaning the current directory", () => {
    expect(stripAppImageRuntimeEnv({ APPDIR: appDir, PATH: `${appDir}/usr/bin:` }).PATH).toBe(":");
  });
});
