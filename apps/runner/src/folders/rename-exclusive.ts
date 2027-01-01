import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

/** A same-disk rename that can never replace a file. No answer may mean the rename did happen. */
export async function renameExclusive(helper: string, source: string, target: string) {
  const result = await run(helper, ["rename-exclusive", source, target], { timeout: 30_000 }).catch(
    () => null,
  );
  return result?.stdout === "placed" || result?.stdout === "exists" ? result.stdout : null;
}
