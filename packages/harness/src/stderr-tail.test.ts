import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { createStderrTailCollector, waitForStderrTail } from "./stderr-tail.js";

describe("StderrTailCollector", () => {
  it("waits briefly for EOF so fast-crash stderr lines are captured before formatting", async () => {
    const stream = new PassThrough();
    const lines: string[] = [];
    const collector = createStderrTailCollector(stream, {
      onLine: (line) => lines.push(line),
      secrets: ["top-secret-key"],
    });
    stream.write("starting cli...\n");
    setTimeout(() => {
      stream.write("fatal: auth failed for top-secret-key\n");
      stream.end();
    }, 25);

    const tail = await waitForStderrTail(collector, 500);
    expect(collector.ended).toBe(true);
    expect(tail).toContain("starting cli...");
    expect(tail).toContain("fatal: auth failed");
    expect(tail).not.toContain("top-secret-key");
    expect(lines).toHaveLength(2);
  });

  it("bounds waitForFlush on a hanging stderr stream without blocking indefinitely", async () => {
    const stream = new PassThrough();
    const collector = createStderrTailCollector(stream);
    stream.write("still open line\n");
    const started = Date.now();
    const tail = await collector.waitForFlush(50);
    expect(Date.now() - started).toBeLessThan(500);
    expect(collector.ended).toBe(false);
    expect(tail).toBe("still open line");
    stream.end();
  });

  it("caps retained lines and bytes cleanly", async () => {
    const stream = new PassThrough();
    const collector = createStderrTailCollector(stream, { maxChars: 512, maxLines: 5 });
    for (let i = 0; i < 20; i += 1) {
      stream.write(`line-${i}\n`);
    }
    stream.end();
    const tail = await collector.waitForFlush(500);
    expect(collector.lines()).toEqual(["line-15", "line-16", "line-17", "line-18", "line-19"]);
    expect(tail).toContain("line-19");
    expect(tail).not.toContain("line-0");
  });
});
