import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PopUpStore, popUpsInView } from "./pop-ups.js";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const titles = (store: PopUpStore) => store.getSnapshot().map(({ title }) => title);
const keys = (store: PopUpStore) => store.getSnapshot().map(({ key }) => key);

it("counts only the time one is in view, and keeps what is left while it is being read", () => {
  const store = new PopUpStore();
  store.done("Saved");
  vi.advanceTimersByTime(60_000);
  expect(titles(store)).toEqual(["Saved"]);

  const pause = store.run(keys(store));
  vi.advanceTimersByTime(4_000);
  pause();
  vi.advanceTimersByTime(60_000);
  expect(titles(store)).toEqual(["Saved"]);

  store.run(keys(store));
  vi.advanceTimersByTime(499);
  expect(titles(store)).toEqual(["Saved"]);
  vi.advanceTimersByTime(1);
  expect(titles(store)).toEqual([]);
});

it("gives one with more to read or an action longer than one line of words", () => {
  const store = new PopUpStore();
  store.done("Archived", { label: "Undo", run: () => undefined });
  store.run(keys(store));
  vi.advanceTimersByTime(7_999);
  expect(titles(store)).toEqual(["Archived"]);
  vi.advanceTimersByTime(1);
  expect(titles(store)).toEqual([]);
});

it("keeps a failure and a question until they are closed or acted on", () => {
  const store = new PopUpStore();
  const run = vi.fn();
  store.failed({ title: "Couldn’t close this tab.", detail: "The computer is unavailable." });
  store.show("ask", { title: "Send it?", tone: "asking", action: { label: "Answer", run } });
  store.run(keys(store));
  vi.advanceTimersByTime(600_000);
  expect(titles(store)).toEqual(["Couldn’t close this tab.", "Send it?"]);

  store.act("show:ask");
  expect(run).toHaveBeenCalledOnce();
  store.close(keys(store)[0]!);
  expect(titles(store)).toEqual([]);
});

it("says the same failure once, however often the control is pressed", () => {
  const store = new PopUpStore();
  store.failed("Couldn’t save.");
  store.failed("Couldn’t save.");
  expect(titles(store)).toEqual(["Couldn’t save."]);
});

it("changes what stands for a thing in place, and tells an action it lapsed", () => {
  const store = new PopUpStore();
  const lapse = vi.fn();
  const run = vi.fn();
  const close = store.show("task:1", { title: "Input needed", tone: "asking" });
  store.done("Saved");
  store.show("task:1", {
    title: "Finished",
    action: { label: "Open task", run, lapse },
  });
  expect(titles(store)).toEqual(["Finished", "Saved"]);
  close();
  expect(titles(store)).toEqual(["Saved"]);
  expect(lapse).toHaveBeenCalledOnce();
  expect(run).not.toHaveBeenCalled();
});

it("gives what stays and what passes room of their own, the newest first", () => {
  const store = new PopUpStore();
  store.failed("One");
  store.failed("Two");
  store.failed("Three");
  store.done("Saved");
  const inView = popUpsInView(store.getSnapshot(), { staying: 2, passing: 1 });
  expect(inView.map(({ title }) => title)).toEqual(["Two", "Three", "Saved"]);
  // Room for one: what leaves by itself, then the newest of what stays.
  const one = () => popUpsInView(store.getSnapshot(), "one").map(({ title }) => title);
  expect(one()).toEqual(["Saved"]);
  store.close(inView[1]!.key);
  expect(
    popUpsInView(store.getSnapshot(), { staying: 2, passing: 1 }).map(({ title }) => title),
  ).toEqual(["One", "Two", "Saved"]);
  store.close(inView[2]!.key);
  expect(one()).toEqual(["Two"]);
});
