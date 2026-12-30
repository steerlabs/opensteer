import { createReadStream, constants as fsConstants } from "node:fs";
import { open } from "node:fs/promises";
import { dirname } from "node:path";
import { noFollowFlag, syncDirectory } from "@opensteer/shared/privateFiles";

const writtenAtOnce = 1024 * 1024;

/**
 * Adds lines to a private file, on disk when this returns. They begin on a line of their own, also
 * after one that a power cut left without its end. `take` hears before each piece how long it is.
 */
export async function appendLines(
  path: string,
  lines: Iterable<string>,
  take: (bytes: number) => Promise<void>,
): Promise<void> {
  const handle = await open(
    path,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | noFollowFlag(),
    0o600,
  );
  let begins: boolean;
  try {
    begins = (await handle.stat()).size === 0;
    const write = async (text: string) => {
      const bytes = Buffer.from(text);
      await take(bytes.byteLength);
      await handle.appendFile(bytes);
    };
    let text = "\n";
    for (const line of lines) {
      text += `${line}\n`;
      if (text.length < writtenAtOnce) continue;
      await write(text);
      text = "";
    }
    if (text) await write(text);
    await handle.sync();
  } finally {
    await handle.close();
  }
  // Its name is on disk from the first time on.
  if (begins) await syncDirectory(dirname(path));
}

/** The lines of a file, one after another, with where each begins; none where there is no file. */
export async function* linesIn(
  path: string,
): AsyncGenerator<{ readonly line: string; readonly at: number }> {
  let begun: Buffer[] = [];
  let at = 0;
  let next = 0;
  try {
    for await (const bytes of createReadStream(path) as AsyncIterable<Buffer>) {
      let from = 0;
      for (let end: number; (end = bytes.indexOf(10, from)) !== -1; from = end + 1) {
        const line = Buffer.concat([...begun, bytes.subarray(from, end)]);
        next += end + 1 - from;
        yield { line: line.toString("utf8"), at };
        at = next;
        begun = [];
      }
      if (from === bytes.byteLength) continue;
      begun.push(bytes.subarray(from));
      next += bytes.byteLength - from;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (begun.length > 0) yield { line: Buffer.concat(begun).toString("utf8"), at };
}
