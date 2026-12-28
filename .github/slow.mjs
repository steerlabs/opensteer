import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
const fsp = createRequire(import.meta.url)("node:fs/promises"), ms = Number(process.env.SLOW_DISK_MS ?? 0);
if (ms) {
  for (const name of ["readFile", "writeFile", "stat", "lstat", "utimes", "link", "rm", "readdir", "open"]) {
    const real = fsp[name];
    fsp[name] = async (...a) => {
      if (String(a[0]).startsWith(tmpdir())) await new Promise((resolve) => setTimeout(resolve, ms));
      return real.apply(fsp, a);
    };
  }
  syncBuiltinESMExports();
}
