import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { OpencodeProtocolError } from "./failures.js";
import { OpencodeSseParser } from "./sse.js";

describe("OpenCode SSE framing", () => {
  it("handles arbitrary UTF-8 chunk boundaries, CRLF, comments and multiline data", () => {
    const messages: string[] = [];
    const parser = new OpencodeSseParser((data) => messages.push(data));
    const bytes = Buffer.from(
      ": heartbeat\r\nid: event\r\nevent: thing\r\r\ndata: 雪❄️\r\ndata:  two\r\n\r\n",
    );
    for (const byte of bytes) parser.push(Buffer.of(byte));
    expect(messages).toEqual(["雪❄️\n two"]);
  });

  it("assembles a one-megabyte line from small chunks", () => {
    const data = "🐳".repeat(256 * 1024);
    const bytes = Buffer.from(`data: ${data}\n\n`);
    let message = "";
    const parser = new OpencodeSseParser((value) => {
      message = value;
    });
    for (let offset = 0; offset < bytes.length; offset += 257)
      parser.push(bytes.subarray(offset, offset + 257));
    expect(message).toBe(data);
  });

  it("accepts bare CR alongside CRLF and LF without adding spurious event boundaries", () => {
    const messages: string[] = [];
    const parser = new OpencodeSseParser((data) => messages.push(data));
    parser.push(Buffer.from("data: first\r"));
    parser.push(Buffer.from("\ndata: second\r\r"));
    parser.push(Buffer.from("data: third\n\n"));
    expect(messages).toEqual(["first\nsecond", "third"]);
  });

  it("rejects an oversized unterminated line", () => {
    const parser = new OpencodeSseParser(() => undefined, 12);
    parser.push(Buffer.from("data: abc"));
    expect(() => parser.push(Buffer.from("defg"))).toThrow(OpencodeProtocolError);
  });

  it("scans ten megabytes of small frames within a linear-time budget", () => {
    const frame = "data: " + "x".repeat(248) + "\n\n";
    const bytes = Buffer.from(frame.repeat(40_960));
    let count = 0;
    const parser = new OpencodeSseParser(() => {
      count++;
    });
    const start = performance.now();
    for (let offset = 0; offset < bytes.length; offset += 65_537)
      parser.push(bytes.subarray(offset, offset + 65_537));
    expect(count).toBe(40_960);
    expect(performance.now() - start).toBeLessThan(1_500);
  });
});
