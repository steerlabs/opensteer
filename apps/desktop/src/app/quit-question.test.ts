import { expect, it, vi } from "vitest";
import {
  parentedQuitFailure,
  parentedQuitQuestion,
  quitQuestionParentOptions,
} from "./quit-question.js";

function fixture(answer: Promise<{ response: number }>) {
  const parent = {
    destroyed: false,
    center: vi.fn(),
    show: vi.fn(),
    showInactive: vi.fn(),
    isDestroyed() {
      return this.destroyed;
    },
    destroy: vi.fn(function (this: { destroyed: boolean }) {
      this.destroyed = true;
    }),
  };
  const showMessageBox = vi.fn(() => answer);
  const shown = vi.fn();
  const createParent = vi.fn(() => parent);
  const window = { focus: vi.fn(), createParent, showMessageBox, shown };
  return { ask: parentedQuitQuestion(window), createParent, parent, showMessageBox, shown, window };
}
const question = { message: "Quit Opensteer?", detail: "Agents can’t use this Mac." };

it("asks as a sheet on its own parent, with the shutdown's signal, and takes the parent away after", async () => {
  const { ask, parent, showMessageBox, shown } = fixture(Promise.resolve({ response: 0 }));
  const signal = new AbortController().signal;
  await expect(ask(question, signal)).resolves.toBe(true);
  expect(showMessageBox).toHaveBeenCalledWith(
    parent,
    expect.objectContaining({ message: question.message, signal, cancelId: 1, defaultId: 1 }),
  );
  expect(shown).toHaveBeenCalledOnce();
  expect(parent.destroy).toHaveBeenCalledOnce();
  expect(quitQuestionParentOptions("Opensteer")).toMatchObject({ show: false, transparent: true });
});

it("treats a question the shutdown dismissed as unanswered, and still removes its parent", async () => {
  const dismissed = Promise.withResolvers<{ response: number }>();
  const { ask, parent } = fixture(dismissed.promise);
  const shutdown = new AbortController();
  const asking = ask(question, shutdown.signal);
  shutdown.abort(new Error("logging out"));
  // Electron answers a dismissed sheet with its cancel button.
  dismissed.resolve({ response: 1 });
  await expect(asking).rejects.toThrow("logging out");
  expect(parent.destroy).toHaveBeenCalledOnce();
});

it("leaves the keyboard where it is when it isn't told to take it", async () => {
  const parent = {
    center: vi.fn(),
    show: vi.fn(),
    showInactive: vi.fn(),
    isDestroyed: () => false,
    destroy: vi.fn(),
  };
  const showMessageBox = vi.fn(async (_parent: unknown, _options: unknown) => ({ response: 1 }));
  const ask = parentedQuitQuestion({ createParent: () => parent, showMessageBox });
  await expect(
    ask({ ...question, cancel: "Keep Waiting" }, new AbortController().signal),
  ).resolves.toBe(false);
  // Failure mode: a password half typed into macOS's own prompt goes to Opensteer instead.
  expect(parent.show).not.toHaveBeenCalled();
  expect(parent.showInactive).toHaveBeenCalledOnce();
  expect(showMessageBox.mock.calls[0]![1]).toMatchObject({
    buttons: [expect.any(String), "Keep Waiting"],
  });
});

it("asks nothing once the shutdown began", async () => {
  const { ask, showMessageBox } = fixture(Promise.resolve({ response: 0 }));
  const shutdown = new AbortController();
  shutdown.abort(new Error("already quitting"));
  await expect(ask(question, shutdown.signal)).rejects.toThrow("already quitting");
  expect(showMessageBox).not.toHaveBeenCalled();
});

it("says that Quit failed as a sheet too, so that the app goes on behind it", async () => {
  const read = Promise.withResolvers<{ response: number }>();
  const { createParent, parent, showMessageBox, window } = fixture(read.promise);
  const { signal } = new AbortController();
  const telling = parentedQuitFailure(window, signal)();
  // Without a parent macOS stops the whole app until somebody presses OK.
  expect(showMessageBox).toHaveBeenCalledWith(
    parent,
    expect.objectContaining({ type: "error", message: "Opensteer didn’t quit", signal }),
  );
  expect(parent.destroy).not.toHaveBeenCalled();
  read.resolve({ response: 0 });
  await telling;
  expect(parent.destroy).toHaveBeenCalledOnce();

  createParent.mockImplementationOnce(() => {
    throw new Error("no window");
  });
  await expect(parentedQuitFailure(window, signal)()).rejects.toThrow("no window");
  expect(showMessageBox).toHaveBeenCalledOnce();
});
