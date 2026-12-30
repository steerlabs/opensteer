import { CloudComputerIdSchema, zoneWords } from "@opensteer/control-plane-protocol";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cloudComputerSetupBody } from "./portal-pages.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

const id = CloudComputerIdSchema.parse("cc_00000000-0000-4000-8000-000000000001");

function decodeHtml(value: string): string {
  return value
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function mountPreparingPage() {
  const html = cloudComputerSetupBody({
    account: null,
    computer: { id, egress: "pending", status: "preparing" },
    firstTask: { key: "k1", nonce: "n0", statePath: "/state" },
  });
  const scriptMatch = /<script nonce="n0">([\s\S]*?)<\/script>/u.exec(html);
  expect(scriptMatch).not.toBeNull();
  const ideaTexts = [...html.matchAll(/class="idea"[^>]*data-text="([^"]*)"/gu)].map((match) =>
    decodeHtml(match[1]!),
  );
  expect(ideaTexts.length).toBeGreaterThanOrEqual(2);

  const storage = new Map<string, string>();
  const box = {
    value: "",
    maxLength: 2000,
    listeners: new Map<string, () => void>(),
    addEventListener(event: string, listener: () => void) {
      this.listeners.set(event, listener);
    },
    focus() {},
    setSelectionRange() {},
  };
  const limit = { hidden: true };
  const making = { innerHTML: "" };
  const retry = { hidden: true };
  const ideas = ideaTexts.map((text) => {
    let onClick: (() => void) | null = null;
    return {
      dataset: { text },
      addEventListener(event: string, listener: () => void) {
        if (event === "click") onClick = listener;
      },
      click() {
        onClick?.();
      },
    };
  });
  const elements: Record<string, unknown> = { job: box, limit, making, retry };

  runInNewContext(scriptMatch![1]!, {
    Intl,
    AbortSignal,
    fetch: async () => ({ ok: false }),
    setTimeout: () => 0,
    location: { hash: "", pathname: "/", search: "", replace() {} },
    history: { state: null, replaceState() {} },
    sessionStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
    document: {
      getElementById: (elementId: string) => elements[elementId] ?? null,
      querySelector: () => null,
      querySelectorAll: (selector: string) => (selector === ".idea" ? ideas : []),
    },
  });

  return { box, ideas, limit, storage };
}

const trips = [
  { from: "America/Los_Angeles", to: "America/New_York" },
  { from: "America/New_York", to: "America/Los_Angeles" },
  { from: "Asia/Tokyo", to: "America/Los_Angeles" },
  { from: "America/Los_Angeles", to: "Asia/Tokyo" },
];

describe("preparing page suggestion zone at click time", () => {
  it.each(trips)(
    "inserts the arrival zone when a suggestion is clicked after $from → $to",
    ({ from, to }) => {
      vi.stubEnv("TZ", from);
      const { box, ideas, storage } = mountPreparingPage();

      vi.stubEnv("TZ", to);
      expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe(to);
      ideas[0]!.click();

      expect(box.value).toContain(zoneWords(to));
      expect(box.value).not.toContain(zoneWords(from));
      expect(storage.get("k1")).toBe(box.value);

      // Clicking the same suggestion again in the same zone stays deduplicated.
      const once = box.value;
      ideas[0]!.click();
      expect(box.value).toBe(once);
    },
  );

  it("keeps typed text above the suggestion and handles non-DST zones", () => {
    vi.stubEnv("TZ", "America/New_York");
    const { box, ideas } = mountPreparingPage();
    box.value = "Existing note";

    vi.stubEnv("TZ", "America/Phoenix");
    ideas[0]!.click();
    expect(box.value.startsWith("Existing note\n\n")).toBe(true);
    expect(box.value).toContain("Phoenix time");
    expect(box.value).not.toContain("New York time");
  });
});
