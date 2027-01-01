// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { centerFindPassage } from "./thread-find.js";
import {
  click,
  element,
  mount,
  pressEnter,
  typeInto,
  until,
} from "./workspace/workspace.interaction.test-support.js";

const report = Array.from(
  { length: 40 },
  (_, index) => `## Week ${index + 1}\n\nThe order **total** was **42 units**.`,
).join("\n\n");

async function find(query: string, indexed = query) {
  await mount((source) => {
    const id = source.mockLongThread(1);
    const reply = source.getSnapshot().transcripts[id]!.at(-1)!;
    source.mockMessageBody(id, reply.id, report);
    // The mock only searches for literal text. The Host also finds words apart.
    if (indexed !== query) {
      const search = source.searchThreadMessages.bind(source);
      vi.spyOn(source, "searchThreadMessages").mockImplementation((input) =>
        search({ ...input, query: indexed }),
      );
    }
    return `/tasks/${id}`;
  });
  await click(element('button[aria-label="Find in conversation"]'));
  const field = element<HTMLInputElement>(".thread-find input");
  await typeInto(field, query);
  await pressEnter(field);
  return element(".thread-find__result");
}

it("excerpts the requested phrase even when its first word occurs much earlier", async () => {
  const result = await find("week 39");
  const excerpt = element(".thread-find__result-excerpt", result).textContent!;
  expect(excerpt).toContain("Week 39");
  expect(excerpt.length).toBeLessThanOrEqual(180);
});

it("keeps the matched passage in view after the jump settles", async () => {
  const result = await find("week 39");
  const view = element<HTMLElement>(".transcript-scroll");
  const reply = element<HTMLElement>(".msg--assistant__body");
  // The pane starts 100px down the page. Earlier rows grow as the jump settles.
  vi.spyOn(view, "clientHeight", "get").mockReturnValue(400);
  vi.spyOn(view, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 100, 600, 400));
  vi.spyOn(reply, "scrollIntoView").mockImplementation(() => {
    view.scrollTop = 1800;
  });
  let heading = 3800;
  vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(function (this: Range) {
    if (this.toString() !== "Week 39") return new DOMRect();
    const box = new DOMRect(0, 100 + heading - view.scrollTop, 80, 20);
    heading = 3900;
    return box;
  });
  await click(result);
  expect(reply.classList).toContain("transcript__found");
  await until("the heading never settled in the center", () => expect(view.scrollTop).toBe(3710));
});

it("centers a phrase that continues into bold text in the rendered reply", async () => {
  const result = await find("order total", "order");
  const view = element<HTMLElement>(".transcript-scroll");
  const reply = element<HTMLElement>(".msg--assistant__body");
  const scroll = vi.spyOn(reply, "scrollIntoView");
  vi.spyOn(view, "clientHeight", "get").mockReturnValue(400);
  vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(function (this: Range) {
    if (this.toString() !== "order total") return new DOMRect();
    return new DOMRect(0, 600 - view.scrollTop, 80, 20);
  });
  await click(result);
  expect(scroll).not.toHaveBeenCalled();
  expect(view.scrollTop).toBe(410);
});

it("keeps the word excerpt and whole-message jump when the words occur apart", async () => {
  const result = await find("39 40", "39");
  expect(element(".thread-find__result-excerpt", result).textContent).toContain("Week 39");
  const reply = element<HTMLElement>(".msg--assistant__body");
  const scroll = vi.spyOn(reply, "scrollIntoView");
  await click(result);
  expect(scroll).toHaveBeenCalledWith({ block: "center" });
});

it.each(["Novémber\norders", "Novémber   orders"])(
  "measures the original text when the browser folds whitespace in %s",
  (phrase) => {
    const view = document.createElement("div");
    const reply = document.createElement("p");
    reply.className = "md-prose";
    reply.textContent = `Earlier   words.   ${phrase} closed.`;
    view.append(reply);
    let measured = "";
    vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(function (this: Range) {
      measured = this.toString();
      return new DOMRect(0, 600, 100, 20);
    });
    expect(centerFindPassage(view, reply, "november orders")).toBe(true);
    expect(measured).toBe(phrase);
  },
);

it("maps a folded phrase to its original offsets across nested formatting", () => {
  const view = document.createElement("div");
  const reply = view.appendChild(document.createElement("div"));
  reply.className = "md-prose";
  reply.innerHTML =
    "<p>Earlier   words. <em>Novémber  </em> <strong>or<code>ders closed</code></strong>.</p>";
  const measure = vi
    .spyOn(Range.prototype, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(0, 600, 100, 20));
  expect(centerFindPassage(view, reply, "november orders")).toBe(true);
  const range = measure.mock.contexts[0] as Range;
  expect(range.startContainer).toBe(reply.querySelector("em")!.firstChild);
  expect(range.startOffset).toBe(0);
  expect(range.endContainer).toBe(reply.querySelector("code")!.firstChild);
  expect(range.endOffset).toBe(4);
});

it.each([
  "<p>order </p><p>total</p>",
  '<p>order <span style="display: block">total</span></p>',
  "<p>order <br>total</p>",
  "<p>order <span hidden>total</span></p>",
  '<p>order <span aria-hidden="true">total</span></p>',
  '<p>order <span style="visibility: hidden">total</span></p>',
  '<p style="display: none">order total</p>',
  '<div data-message-id="other"><p>order total</p></div>',
])("keeps the message jump for text outside one visible block in %s", (html) => {
  const view = document.createElement("div");
  const reply = view.appendChild(document.createElement("div"));
  reply.className = "md-prose";
  reply.innerHTML = html;
  document.body.append(view);
  const measure = vi
    .spyOn(Range.prototype, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(0, 600, 100, 20));
  expect(centerFindPassage(view, reply, "order total")).toBe(false);
  expect(measure).not.toHaveBeenCalled();
});
