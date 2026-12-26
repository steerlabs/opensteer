import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { everyHomeHas } from "../packages/deployment-authority/src/authority.js";

const root = path.resolve(import.meta.dirname, "..");

/**
 * An app opens no Home older than `minimumHostApiVersion`, and every one from there on has
 * `everyHomeHas`. Asking for one of these again brings back both a branch nobody reaches and a
 * first moment in which the answer is not in yet and something goes missing.
 */
it("no app asks a Home for what every Home it opens has", () => {
  const asks = ["packages/client/src", "apps/web/src", "apps/mobile/src"].flatMap((folder) =>
    readdirSync(path.join(root, folder), { recursive: true, encoding: "utf8" })
      .filter((file) => /\.tsx?$/u.test(file) && !/\.test\.tsx?$/u.test(file))
      .flatMap((file) => {
        const source = readFileSync(path.join(root, folder, file), "utf8");
        return [...everyHomeHas]
          .filter((capability) => new RegExp(`(["'\`])${capability}\\1`, "u").test(source))
          .map((capability) => `${folder}/${file} names ${capability}`);
      }),
  );
  expect(asks).toEqual([]);
});
