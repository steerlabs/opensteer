import { Writable } from "node:stream";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { expect, it } from "vitest";
import { startPrivateMachineHost } from "../runtime/private-machine-host.test-support.js";

it("says at a Home's start how many files of withdrawn messages there are", async () => {
  const database = await cloneTestDatabase("host");
  let log = "";
  try {
    const host = await startPrivateMachineHost(database.url, {
      logger: {
        level: "info",
        stream: new Writable({
          write(chunk: Buffer, _encoding, done) {
            log += chunk.toString();
            done();
          },
        }),
      },
    });
    try {
      await expect
        .poll(() => log, { timeout: 20_000 })
        .toContain("Files of withdrawn messages: 0 (0.0 MB).");
    } finally {
      await host.close();
    }
  } finally {
    await database.drop();
  }
}, 120_000);
