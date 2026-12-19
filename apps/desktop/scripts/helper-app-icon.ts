import { execFileSync } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";

/** Writes a signed helper's `AppIcon.icns` from one of the web app's marks. */
export async function writeHelperAppIcon(source: string, destination: string): Promise<void> {
  const iconset = `${destination}.iconset`;
  await rm(iconset, { force: true, recursive: true });
  await mkdir(iconset, { mode: 0o755, recursive: true });
  const master = path.join(iconset, "icon_512x512@2x.png");
  const resize = (size: number, from: string, to: string) =>
    execFileSync("/usr/bin/sips", ["-z", String(size), String(size), from, "--out", to], {
      stdio: "ignore",
    });
  resize(1024, source, master);
  for (const [name, size] of [
    ["icon_16x16", 16],
    ["icon_16x16@2x", 32],
    ["icon_32x32", 32],
    ["icon_32x32@2x", 64],
    ["icon_128x128", 128],
    ["icon_128x128@2x", 256],
    ["icon_256x256", 256],
    ["icon_256x256@2x", 512],
    ["icon_512x512", 512],
  ] as const)
    resize(size, master, path.join(iconset, `${name}.png`));
  execFileSync("/usr/bin/iconutil", ["-c", "icns", iconset, "-o", destination], {
    stdio: "inherit",
  });
  await rm(iconset, { force: true, recursive: true });
}
