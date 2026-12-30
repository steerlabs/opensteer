// @vitest-environment happy-dom
import { act, type ComponentProps } from "react";
import { controlledClientSession } from "@opensteer/client/test-support";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Composer, type ComposerSubmission } from "./composer.js";
import { composerField, rewrite, textareaView } from "./composer-editor.test-support.js";
import { loadTheRest } from "./later.js";

// What these tests are about comes after the first download.
beforeAll(loadTheRest);

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
});

describe("composer connection transitions", () => {
  it("keeps typing and focus through disconnects, blocks Enter and Stop, and sends once after recovery", async () => {
    const node = document.createElement("div");
    document.body.append(node);
    root = createRoot(node);
    const send = vi.fn(async () => undefined);
    const stop = vi.fn(async () => undefined);
    const { connection } = controlledClientSession();
    const render = (disabled: boolean) =>
      act(() =>
        root.render(
          <Composer
            connection={connection}
            disabled={disabled}
            onSend={send}
            onStop={stop}
            placeholder="Reply…"
            running
          />,
        ),
      );
    render(false);
    const field = textareaView(composerField(node));
    field.focus();
    render(true);
    expect(field.disabled).toBe(false);
    expect(field.readOnly).toBe(false);
    expect(document.activeElement).toBe(field.element);
    act(() => {
      rewrite(field.element, "Keep this draft");
    });
    await act(async () =>
      field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
    );
    expect(send).not.toHaveBeenCalled();
    const stopButton = node.querySelector<HTMLButtonElement>('[aria-label="Stop the run"]')!;
    expect(stopButton.disabled).toBe(true);
    await act(async () => stopButton.click());
    expect(stop).not.toHaveBeenCalled();
    render(false);
    expect(field.value).toBe("Keep this draft");
    // Typed against a running turn, the send arrow sits beside Stop rather than replacing it.
    const sendButton = node.querySelector<HTMLButtonElement>('[aria-label="Send message"]')!;
    expect(sendButton.disabled).toBe(false);
    expect(node.querySelector('[aria-label="Stop the run"]')).not.toBeNull();
    await act(async () => sendButton.click());
    expect(send).toHaveBeenCalledExactlyOnceWith("Keep this draft", {
      attachments: [],
      delivery: "auto",
      idempotencyKey: expect.any(String),
      places: [],
      scope: connection.getSnapshot().scope,
    });
    expect(field.value).toBe("");
    expect(node.querySelector('[aria-label="Send message"]')).toBeNull();
    expect(node.textContent).not.toContain("Reconnect");
  });

  it("keeps an Enter pressed while its AI is still being read, and sends it once", async () => {
    const node = document.createElement("div");
    document.body.append(node);
    root = createRoot(node);
    const send = vi.fn(async (_body: string, _submission: ComposerSubmission) => undefined);
    const { connection } = controlledClientSession();
    const render = (state: "reading" | "ready" | "none") =>
      act(async () =>
        root.render(
          <Composer
            connection={connection}
            disabled={state !== "ready"}
            gettingReady={state === "reading"}
            onSend={send}
            placeholder="Ask…"
          />,
        ),
      );
    const press = (key: string) =>
      act(async () => {
        composerField(node).dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      });
    const write = (text: string) => act(async () => rewrite(composerField(node), text));
    const words = () => textareaView(composerField(node)).value;

    await render("reading");
    await write("Early");
    await press("Enter");
    await press("Enter");
    expect(send).not.toHaveBeenCalled();
    expect(words()).toBe("Early");
    expect(node.textContent).toContain("Sends as soon as it can.");
    await render("ready");
    expect(send).toHaveBeenCalledExactlyOnceWith("Early", expect.anything());
    expect(words()).toBe("");
    expect(node.textContent).not.toContain("Sends as soon as it can.");

    // Changed words, Escape, and an AI that turns out not to be there: nothing goes by itself.
    send.mockClear();
    const drops: (() => Promise<void>)[] = [
      () => write("Written on"),
      () => press("Escape"),
      () => render("none"),
    ];
    for (const drop of drops) {
      await render("reading");
      await write("Not yet");
      await press("Enter");
      await drop();
      await render("ready");
      expect(send).not.toHaveBeenCalled();
      expect(words()).not.toBe("");
    }
  });

  it("turns Stop off while the main computer is asleep, says why, and still takes a message", async () => {
    const node = document.createElement("div");
    document.body.append(node);
    root = createRoot(node);
    const send = vi.fn(async () => undefined);
    const stop = vi.fn(async () => undefined);
    const session = controlledClientSession();
    session.change({
      name: "Studio Mac",
      phase: "recovering",
      showInterruption: true,
      issue: { code: "connection", reason: "unreachable" },
    });
    act(() =>
      root.render(
        <Composer
          connection={session.connection}
          onSend={send}
          onStop={stop}
          placeholder="Reply…"
          running
        />,
      ),
    );
    const stopButton = node.querySelector<HTMLButtonElement>('[aria-label="Stop the run"]')!;
    expect(stopButton.disabled).toBe(true);
    expect(stopButton.title).toBe("Studio Mac is asleep. Wake it to use your agents.");
    await act(async () => stopButton.click());
    expect(stop).not.toHaveBeenCalled();
    const field = textareaView(composerField(node));
    act(() => rewrite(field.element, "Later is fine"));
    expect(node.querySelector<HTMLButtonElement>('[aria-label="Send message"]')?.disabled).toBe(
      false,
    );
  });

  it("reaches the working agent on Enter, and queues by the second shortcut or the button's menu", async () => {
    const node = document.createElement("div");
    document.body.append(node);
    root = createRoot(node);
    const send = vi.fn(async (_body: string, _submission: ComposerSubmission) => undefined);
    const draw = (props: Partial<ComponentProps<typeof Composer>>) =>
      act(() =>
        root.render(
          <Composer onSend={send} onStop={vi.fn()} placeholder="Reply…" running {...props} />,
        ),
      );
    draw({});
    let field = textareaView(composerField(node));
    const enter = (init: KeyboardEventInit = {}) =>
      act(async () =>
        field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, ...init })),
      );
    const more = () =>
      document.querySelector<HTMLButtonElement>('[aria-label="More ways to send"]');
    expect(more()).toBeNull();
    act(() => rewrite(field.element, "Use the blue one"));
    await enter();
    act(() => rewrite(field.element, "Then deploy it"));
    await enter({ metaKey: true });
    act(() => rewrite(field.element, "Then tell the team"));
    await enter({ ctrlKey: true });
    act(() => rewrite(field.element, "And archive this"));
    await act(async () => more()!.click());
    const choice = (label: string) =>
      [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((item) =>
        item.textContent!.startsWith(label),
      )!;
    expect(choice("Send now")).toBeDefined();
    await act(async () => choice("Queue").click());
    expect(send.mock.calls.map(([body, { delivery }]) => [body, delivery])).toEqual([
      ["Use the blue one", "auto"],
      ["Then deploy it", "queue"],
      ["Then tell the team", "queue"],
      ["And archive this", "queue"],
    ]);

    // Nothing to wait for, or a call's own thread, where every message joins the reply.
    draw({ running: false });
    act(() => rewrite(field.element, "Next"));
    expect(more()).toBeNull();
    await enter({ metaKey: true });
    expect(send.mock.calls.at(-1)).toMatchObject(["Next", { delivery: "auto" }]);
    draw({ variant: "conversation" });
    field = textareaView(composerField(node));
    act(() => rewrite(field.element, "And then?"));
    expect(more()).toBeNull();
  });

  it("stops the reply on Escape, and only while one runs", async () => {
    const node = document.createElement("div");
    document.body.append(node);
    root = createRoot(node);
    const stop = vi.fn(async () => undefined);
    const draw = (running: boolean) =>
      act(() =>
        root.render(
          <Composer onSend={vi.fn()} onStop={stop} placeholder="Reply…" running={running} />,
        ),
      );
    draw(false);
    const field = textareaView(composerField(node));
    const escape = () =>
      act(async () =>
        field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
      );
    await escape();
    expect(stop).not.toHaveBeenCalled();
    draw(true);
    act(() => rewrite(field.element, "Half a thought"));
    await escape();
    expect(stop).toHaveBeenCalledOnce();
    expect(field.value).toBe("Half a thought");
  });

  it("lets a double click on Send go by as Stop takes its place", async () => {
    const node = document.createElement("div");
    document.body.append(node);
    root = createRoot(node);
    const stop = vi.fn(async () => undefined);
    act(() =>
      root.render(<Composer onSend={vi.fn()} onStop={stop} placeholder="Reply…" running />),
    );
    const click = (detail: number) =>
      act(async () =>
        node
          .querySelector(".composer__stop")!
          .dispatchEvent(new MouseEvent("click", { bubbles: true, detail })),
      );
    await click(2);
    expect(stop).not.toHaveBeenCalled();
    await click(1);
    expect(stop).toHaveBeenCalledOnce();
  });

  it("keeps a second Stop press or a held Enter from resuming queued work", async () => {
    const node = document.body.appendChild(document.createElement("div"));
    root = createRoot(node);
    const stop = vi.fn(async () => undefined);
    const resume = vi.fn(async () => undefined);
    const props = { onSend: vi.fn(), onStop: stop, placeholder: "Reply…" };
    act(() => root.render(<Composer {...props} running />));
    const first = node.querySelector<HTMLButtonElement>(".composer__stop")!;
    first.focus();
    await act(async () => first.click());
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      act(() => root.render(<Composer {...props} onResume={resume} />));
      const next = node.querySelector<HTMLButtonElement>(".composer__resume")!;
      await act(async () => next.click());
      expect(stop).toHaveBeenCalledOnce();
      expect(resume).not.toHaveBeenCalled();
      expect(next).not.toBe(first);
      const enter = (repeat: boolean) =>
        act(async () => {
          composerField(node).dispatchEvent(
            new KeyboardEvent("keydown", { key: "Enter", repeat, bubbles: true }),
          );
        });
      await enter(false);
      act(() => void vi.advanceTimersByTime(1_499));
      expect(next.disabled).toBe(true);
      act(() => void vi.advanceTimersByTime(1));
      await enter(true);
      expect(next.disabled).toBe(true);
      expect(resume).not.toHaveBeenCalled();
      act(() => {
        composerField(node).dispatchEvent(
          new KeyboardEvent("keyup", { key: "Enter", bubbles: true }),
        );
      });
      act(() => void vi.advanceTimersByTime(0));
      expect(next.disabled).toBe(false);
      await enter(false);
      expect(resume).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["mouse", "touch"])(
    "waits for the %s press to end when Stop settles over a slow connection",
    async (pointerType) => {
      const node = document.body.appendChild(document.createElement("div"));
      root = createRoot(node);
      const resume = vi.fn(async () => undefined);
      const props = { onSend: vi.fn(), onStop: vi.fn(), onResume: resume, placeholder: "Reply…" };
      act(() => root.render(<Composer {...props} running />));
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const stop = node.querySelector<HTMLButtonElement>(".composer__stop")!;
        expect(stop.disabled).toBe(false);
        act(() => root.render(<Composer {...props} stopping />));
        const next = node.querySelector<HTMLButtonElement>(".composer__resume")!;
        act(() => void vi.advanceTimersByTime(3_000));
        expect(next.disabled).toBe(true);
        act(() => root.render(<Composer {...props} />));
        act(() => void vi.advanceTimersByTime(1_499));
        expect(next.disabled).toBe(true);
        const press = (type: string) =>
          next.dispatchEvent(new PointerEvent(type, { pointerType, pointerId: 2, bubbles: true }));
        act(() => {
          press("pointerdown");
          vi.advanceTimersByTime(1);
        });
        expect(next.disabled).toBe(true);
        act(() => {
          press("pointerup");
          next.click();
        });
        expect(resume).not.toHaveBeenCalled();
        // A tap's click can come a little after the finger is up.
        if (pointerType === "touch") {
          act(() => void vi.advanceTimersByTime(299));
          expect(next.disabled).toBe(true);
        }
        act(() => void vi.advanceTimersByTime(pointerType === "touch" ? 1 : 0));
        expect(next.disabled).toBe(false);
        await act(async () => next.click());
        expect(resume).toHaveBeenCalledOnce();
        act(() => root.render(<Composer {...props} running />));
        expect(node.querySelector<HTMLButtonElement>(".composer__stop")!.disabled).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("waits for a press on Stop even when the control changes under a finger", async () => {
    const node = document.body.appendChild(document.createElement("div"));
    root = createRoot(node);
    const props = { onSend: vi.fn(), onStop: vi.fn(), onResume: vi.fn(), placeholder: "Reply…" };
    act(() => root.render(<Composer {...props} running />));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pointer = { pointerType: "touch", pointerId: 7, bubbles: true };
      const first = node.querySelector<HTMLButtonElement>(".composer__stop")!;
      act(() => {
        first.dispatchEvent(new PointerEvent("pointerdown", pointer));
        root.render(<Composer {...props} />);
      });
      const next = node.querySelector<HTMLButtonElement>(".composer__resume")!;
      act(() => void vi.advanceTimersByTime(1_500));
      expect(next.disabled).toBe(true);
      act(() => {
        document.dispatchEvent(new PointerEvent("pointercancel", pointer));
      });
      act(() => void vi.advanceTimersByTime(0));
      expect(next.disabled).toBe(false);
      expect(props.onResume).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("brings the last message back with Up in an empty field only", async () => {
    const node = document.createElement("div");
    document.body.append(node);
    root = createRoot(node);
    act(() =>
      root.render(
        <Composer lastMessage={() => "Book the table"} onSend={vi.fn()} placeholder="Reply…" />,
      ),
    );
    const field = textareaView(composerField(node));
    const up = () =>
      act(async () =>
        field.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true })),
      );
    await up();
    expect(field.value).toBe("Book the table");
    act(() => rewrite(field.element, "Something else"));
    await up();
    expect(field.value).toBe("Something else");
  });

  // After a Stop that held messages, Send's place offers Resume, as t3code's
  // composer does; writing anything is a message, which sends the held ones on too.
  it("offers Resume in Send's place while a Stop holds work, and Enter on an empty field resumes", async () => {
    const node = document.createElement("div");
    document.body.append(node);
    root = createRoot(node);
    const send = vi.fn(async () => undefined);
    const resume = vi.fn(async () => undefined);
    const draw = (props: {
      running?: boolean;
      onResume?: () => Promise<void>;
      sendBlocked?: string;
    }) =>
      act(() =>
        root.render(
          <Composer
            onSend={send}
            onStop={vi.fn(async () => undefined)}
            placeholder="Reply…"
            {...props}
          />,
        ),
      );
    draw({ onResume: resume });
    const resumeButton = () => node.querySelector<HTMLButtonElement>('[aria-label="Resume"]');
    expect(resumeButton()?.disabled).toBe(false);
    expect(node.querySelector(".composer__send:not(.composer__resume)")).toBeNull();
    const field = textareaView(composerField(node));
    await act(async () =>
      field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
    );
    expect(resume).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    await act(async () => resumeButton()!.click());
    expect(resume).toHaveBeenCalledTimes(2);

    // Writing gives Send its place back, and Enter sends the words.
    act(() => rewrite(field.element, "Do this instead"));
    expect(resumeButton()).toBeNull();
    expect(node.querySelector('[aria-label="Send message"]')).not.toBeNull();
    await act(async () =>
      field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
    );
    expect(send).toHaveBeenCalledTimes(1);
    expect(resume).toHaveBeenCalledTimes(2);

    // While a turn runs, Stop owns the slot; with nothing held there is no Resume.
    draw({ onResume: resume, running: true });
    expect(resumeButton()).toBeNull();
    expect(node.querySelector('[aria-label="Stop the run"]')).not.toBeNull();
    draw({});
    expect(resumeButton()).toBeNull();
    expect(node.querySelector('[aria-label="Send message"]')).not.toBeNull();
    // What blocks a message blocks Resume too: the held work could not start either.
    draw({ onResume: resume, sendBlocked: "This task's AI account is unavailable." });
    expect(resumeButton()).toBeNull();
  });

  it("restores a failed submission and keeps archived threads read-only", async () => {
    const node = document.createElement("div");
    root = createRoot(node);
    const send = vi.fn(async () => {
      throw new Error("Not sent");
    });
    const render = (readOnly: boolean) =>
      act(() => root.render(<Composer onSend={send} placeholder="Reply…" readOnly={readOnly} />));
    render(false);
    const field = textareaView(composerField(node));
    // A refused message comes back as the exact Markdown it was sent as.
    const words = "Preserve [the plan](opensteer:thr_12345678-1234-4234-8234-123456789abc) me";
    act(() => {
      rewrite(field.element, words);
    });
    await act(async () =>
      node.querySelector<HTMLButtonElement>('[aria-label="Send message"]')!.click(),
    );
    expect(send).toHaveBeenCalledWith(words, expect.anything());
    expect(field.value).toBe(words);
    expect(node.textContent).toContain("Couldn't confirm");
    render(true);
    expect(field.readOnly).toBe(true);
    expect(node.querySelector<HTMLButtonElement>('[aria-label="Send message"]')!.disabled).toBe(
      true,
    );
  });
});
