import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const src = fileURLToPath(new URL("../../", import.meta.url));
const allowed = new Set([
  "app/app-protocol.ts",
  "app/menu-bar.ts",
  "app/published-app-protocol.ts",
  "bridge/registration.ts",
  "browser/capture/tab-capture-service.ts",
  "browser/extensions/extension-router.ts",
  "browser/extensions/web-store.ts",
]);

it("keeps Electron singleton registrations in their process-lifetime owners", () => {
  const registration =
    /\b(?:protocol\s*\.\s*handle|setDisplayMediaRequestHandler|ipcMain\s*\.\s*handle)\s*\(/;
  const violations = readdirSync(src, { recursive: true, encoding: "utf8" })
    .map((file) => file.split(path.sep).join("/"))
    .filter(
      (file) =>
        file.endsWith(".ts") &&
        !/\.(?:test|spec)\.ts$/.test(file) &&
        !file.split("/").includes("test-support") &&
        !allowed.has(file) &&
        registration.test(readFileSync(path.join(src, file), "utf8")),
    );
  expect(
    violations,
    "Electron protocol, display-media and invoke handlers use process-wide or partition-wide slots. Install them in the process-lifetime owner so restartable runtimes cannot re-register them.",
  ).toEqual([]);
});
