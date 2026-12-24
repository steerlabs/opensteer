/**
 * Make the key that signs the catalog, once: the private half into a new file only its owner can
 * read, outside this repository, and the public half into `plugins/catalog-keys.json`, which every
 * Host build pins. Replacing a key takes a release of the Host with both, then a catalog signed by
 * the new one.
 *
 *   pnpm catalog:key --out <file>
 */
import { parseArgs } from "node:util";

const usage = `Usage:
  pnpm catalog:key --out <file>

Options:
  --out <file>  New private key file, outside this repository. Keep it secret and backed up.
  -h, --help    Show this help

Adds the public key to plugins/catalog-keys.json. Commit that file; never the private key.`;

const { values } = parseArgs({
  options: { out: { type: "string" }, help: { type: "boolean", short: "h", default: false } },
});
if (values.help) {
  console.log(usage);
  process.exit(0);
}
if (!values.out) throw new Error("--out <file> is required (pass --help for usage)");
const { makeCatalogKey } = await import("./sign.ts");
await makeCatalogKey(values.out);
