import { describe, expect, it, vi } from "vitest";
import { OperationOutcomeUnknown } from "../agent-work/agent-work-service.js";
import {
  carrySiteStorage,
  notCarried,
  storageSites,
  type StorageEnd,
  type StorageOutcome,
} from "./site-storage-carry.js";

const cookie = (domain: string, partitionKey?: string) => ({
  domain,
  expires: -1,
  httpOnly: true,
  name: "sid",
  path: "/",
  secure: true,
  value: "v",
  ...(partitionKey ? { partitionKey } : {}),
});

it("takes the hosts the cookies name and where the person was, each by its site", () => {
  const sites = storageSites(
    [
      {
        site: "https://example.com",
        cookies: [cookie(".example.com"), cookie("App.Example.COM"), cookie("app.example.com")],
      },
      { site: "https://shop.test", cookies: [cookie("pay.test", "https://shop.test")] },
    ],
    ["https://mail.example.com", "https://chat.test:8443"],
  );
  expect(
    [...sites].map(([site, { addresses, cookies }]) => [site, [...addresses], cookies]),
  ).toEqual([
    [
      "https://example.com",
      ["https://example.com", "https://app.example.com", "https://mail.example.com"],
      true,
    ],
    ["https://shop.test", [], true],
    ["https://chat.test", ["https://chat.test:8443"], false],
  ]);
});

describe("carrying", () => {
  /** What each address of the source keeps, cut into parts of three; the target answers `written`. */
  async function carry(
    kept: Record<string, string | Error>,
    written: (address: string, last: boolean) => "written" | "open" | "unknown" | Error = () =>
      "written",
    partial = false,
    assertAllowed?: () => Promise<void>,
  ) {
    const got: Record<string, string> = {};
    let closed = 0;
    const close = async () => void (closed += 1);
    const from: StorageEnd = {
      close,
      read: async (address, offset) => {
        const text = kept[address] ?? "";
        if (text instanceof Error) throw text;
        return { part: text.slice(offset, offset + 3), size: text.length, partial };
      },
    } as StorageEnd;
    const to: StorageEnd = {
      close,
      write: async (address, { offset, size, part }) => {
        const last = offset + part.length >= size;
        const answer = written(address, last);
        if (answer instanceof Error) throw answer;
        got[address] = (offset ? got[address] : "") + part;
        return last ? answer : "more";
      },
    } as StorageEnd;
    const sites = storageSites(
      [{ site: "https://a.test", cookies: [cookie("a.test"), cookie("app.a.test")] }],
      ["https://visited.test"],
    );
    const outcomes: Map<string, StorageOutcome> = notCarried(sites);
    await carrySiteStorage(from, to, sites, outcomes, assertAllowed).catch(() => {});
    return { got, outcomes: Object.fromEntries(outcomes), closed };
  }

  it("carries every part of every address, also of a site without cookies, and lets go", async () => {
    const kept = { "https://app.a.test": "1234567", "https://visited.test": "ab" };
    expect(await carry(kept)).toEqual({
      got: { "https://a.test": "", "https://app.a.test": "1234567", "https://visited.test": "ab" },
      outcomes: { "https://a.test": "copied", "https://visited.test": "copied" },
      closed: 2,
    });
  });

  it("leaves a site alone that only the history knew and that keeps nothing", async () => {
    const { got, outcomes } = await carry({});
    expect(outcomes["https://visited.test"]).toBe("nothing");
    expect(got).not.toHaveProperty("https://visited.test");
  });

  it("does not name a site that has no address of its own here", async () => {
    const sites = storageSites(
      [{ site: "https://shop.test", cookies: [cookie("pay.test", "https://shop.test")] }],
      [],
    );
    const outcomes = notCarried(sites);
    const end = { close: async () => {} } as StorageEnd;
    await carrySiteStorage(end, end, sites, outcomes);
    expect(outcomes.get("https://shop.test")).toBe("copied");
  });

  it("does not follow a source that breaks its own count, nor a target that never ends", async () => {
    const [address] = ["https://a.test"];
    const run = async (
      read: (offset: number) => { part: string; size: number },
      written: "more" | "written" = "written",
    ) => {
      let reads = 0;
      const close = async () => {};
      const from = {
        close,
        read: async (_: string, offset: number) => {
          if (++reads > 50) throw new Error("It never ends.");
          return { ...read(offset), partial: false };
        },
      } as StorageEnd;
      const to: StorageEnd = {
        close,
        write: async (_, { offset, size, part }) =>
          offset + part.length < size ? "more" : written,
      } as StorageEnd;
      const sites = storageSites([{ site: address!, cookies: [cookie("a.test")] }], []);
      const outcomes = notCarried(sites);
      await carrySiteStorage(from, to, sites, outcomes);
      return { outcome: outcomes.get(address!), reads };
    };
    expect(await run(() => ({ part: "", size: 1_000 }))).toEqual({
      outcome: "may-ask-again",
      reads: 1,
    });
    const grows = await run((offset) => ({ part: "ab", size: offset + 4 }));
    expect(grows).toEqual({ outcome: "may-ask-again", reads: 2 });
    const over = await run(() => ({ part: "abc", size: 2 }));
    expect(over).toEqual({ outcome: "may-ask-again", reads: 1 });
    // The last part is there, and the target says it wants more: it may have written.
    expect((await run(() => ({ part: "ab", size: 2 }), "more")).outcome).toBe("unknown");
  });

  it("ends within its time also in the middle of a site", async () => {
    vi.useFakeTimers();
    try {
      const { got, outcomes } = await carry({ "https://a.test": "1234567" }, () => {
        vi.advanceTimersByTime(6 * 60_000);
        return "written";
      });
      expect(outcomes["https://a.test"]).toBe("may-ask-again");
      expect(got["https://a.test"]).toBe("123");
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks between two sites whether the caller still may, and stops there", async () => {
    let asked = 0;
    const kept = { "https://a.test": "12", "https://visited.test": "ab" };
    const { got, outcomes, closed } = await carry(kept, undefined, false, async () => {
      if (++asked > 1) throw new Error("This agent was disconnected.");
    });
    expect(closed).toBe(2);
    expect(outcomes).toEqual({ "https://a.test": "copied", "https://visited.test": "nothing" });
    expect(got).not.toHaveProperty("https://visited.test");
  });

  it("says the worst of a site's addresses", async () => {
    const open = await carry({}, (address) => (address === "https://a.test" ? "open" : "written"));
    expect(open.outcomes["https://a.test"]).toBe("open");
    const partial = await carry({ "https://a.test": "123" }, undefined, true);
    expect(partial.outcomes["https://a.test"]).toBe("may-ask-again");
  });

  it("goes on after a site whose link broke, and knows nothing only of the last part", async () => {
    const kept = { "https://a.test": "123456", "https://visited.test": "ab" };
    const lost = new OperationOutcomeUnknown("lost");
    const before = await carry(kept, (address, last) =>
      address === "https://a.test" && !last ? new Error("gone") : "written",
    );
    expect(before.outcomes).toEqual({
      "https://a.test": "may-ask-again",
      "https://visited.test": "copied",
    });
    const after = await carry(kept, (address, last) =>
      address === "https://a.test" && last ? lost : "written",
    );
    expect(after.outcomes).toEqual({
      "https://a.test": "unknown",
      "https://visited.test": "copied",
    });
  });
});
