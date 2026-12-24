/**
 * Sign a finished snapshot, so Hosts take its index: writes `index.json.sig` beside it.
 *
 *   pnpm catalog:sign --dir <snapshot> --key <private key file>
 */
import { parseArgs } from "node:util";

const usage = `Usage:
  pnpm catalog:sign --dir <snapshot> --key <private key file>

Options:
  --dir <snapshot>  Snapshot directory from pnpm catalog:snapshot
  --key <file>      Private key from pnpm catalog:key, whose public half this repository pins
  -h, --help        Show this help`;

const { values } = parseArgs({
  options: {
    dir: { type: "string" },
    key: { type: "string" },
    help: { type: "boolean", short: "h", default: false },
  },
});
if (values.help) {
  console.log(usage);
  process.exit(0);
}
if (!values.dir || !values.key)
  throw new Error("--dir <snapshot> and --key <file> are required (pass --help for usage)");
const { signSnapshot } = await import("./sign.ts");
const { snapshot, epoch } = await signSnapshot(values.dir, values.key);
console.log(`Signed ${snapshot} (epoch ${epoch})`);
