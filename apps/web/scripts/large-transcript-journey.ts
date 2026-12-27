/**
 * An overnight task in real Chromium, using the production renderer and event
 * reducer. The mock supplies only Host state; it does not test transport paging.
 *
 * Failures this journey must catch before changing the layout or scroll owner:
 * - a large transcript expands the outer body, hiding its latest row even while
 *   the inner scroller claims to be at the bottom;
 * - opening a narrow Work panel leaves a blank clipped viewport or hides input;
 * - leaving A scrolled up makes a newly opened B inherit A's scroll intent;
 * - returning to A loses its place, or live updates pull it away from that place;
 * - jumping to latest is itself outside the viewport, or subsequent work stops
 *   following the tail;
 * - a reload or smaller window loses the newest content or composer.
 *
 * Run through pnpm test:vm. Set OPENSTEER_LARGE_TRANSCRIPT_EVIDENCE_DIR inside
 * the guest's exported artifacts directory. Every check keeps geometry, and
 * screenshots plus result.json remain available when an assertion fails.
 */
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TranscriptFixtureSnapshot, TranscriptEntry } from "@opensteer/client/host";
import type { MockHostClient } from "@opensteer/client/mock";
import type { ThreadId } from "@opensteer/core";
import type { BrowserContext, Page } from "playwright-core";
import { expectThat, finishJourney, journeyChecks, openMockWeb } from "./mock-web-journey.js";

const directory = path.resolve(
  process.env.OPENSTEER_LARGE_TRANSCRIPT_EVIDENCE_DIR ??
    path.join(tmpdir(), "opensteer-large-transcript-evidence"),
);
const threadA = "thr_00000000-0000-4000-8000-000000000002";
const threadB = "thr_00000000-0000-4000-8000-000000000003";
const fixture = (() => {
  const entries: TranscriptEntry[] = [];
  let messages = 0;
  let tools = 0;
  const id = (prefix: string, number: number) =>
    `${prefix}_00000000-0000-4000-8000-${number.toString().padStart(12, "0")}`;
  const at = () => new Date(Date.UTC(2026, 9, 25) + entries.length * 5_000).toISOString();
  for (let run = 1; run <= 188; run++) {
    const runId = id("run", run);
    const began = at();
    const messageCount = 5 + Number(run <= 144);
    const toolCount = 5 + Number(run <= 138);
    for (let step = 0; step < 18 + Number(run <= 4); step++) {
      entries.push({
        kind: "reasoning",
        id: `reasoning-${run}-${step}`,
        runId,
        createdAt: at(),
        state: "done",
        text: `Inspecting synthetic step ${step} of run ${run}.\n`.repeat(8),
      });
      if (step < toolCount) {
        const callId = `call-${++tools}`;
        entries.push({
          kind: "tool",
          id: `tool:${runId}:${callId}`,
          callId,
          runId,
          createdAt: at(),
          tool: { namespace: "functions", name: "exec_command" },
          arguments: { cmd: "read synthetic output" },
          output: {
            text: `Synthetic output for tool ${tools}: a repeatable line of diagnostic text.\n`.repeat(
              56,
            ),
          },
          state: "done",
          streamText: "",
          isError: false,
          integration: null,
          step: { kind: "command", effect: "write", target: "read synthetic output" },
        });
      }
      if (step < messageCount) {
        const messageId = id("msg", ++messages);
        if (messages === 1084) continue;
        entries.push({
          kind: "message",
          messageKind: "assistant",
          id: messageId,
          runId,
          createdAt: at(),
          author: { kind: "platform", cause: "synthetic fixture" },
          body:
            `## Run ${run}, update ${step + 1}\n\n` +
            "This synthetic update records the work completed so far. The next step checks the same task without relying on private data.\n\n".repeat(
              8,
            ),
        });
      }
    }
    if (run === 188)
      entries.push({
        kind: "message",
        messageKind: "assistant",
        id: id("msg", messages),
        runId,
        createdAt: at(),
        author: { kind: "platform", cause: "synthetic fixture" },
        body: "Overnight transcript complete. This is the newest reply.",
      });
    entries.push({
      kind: "run",
      id: `run:${runId}`,
      runId,
      createdAt: began,
      endedAt: at(),
      status: "completed",
      replyMessageId: id("msg", messages),
      error: null,
    });
  }
  return {
    entries,
    newestMessageId: id("msg", messages),
    counts: {
      runs: 188,
      messages,
      tools,
      bytes: Buffer.byteLength(JSON.stringify(entries)),
      entries: entries.length,
    },
  };
})();
const { checks, check, abort } = journeyChecks();
await mkdir(directory, { recursive: true });
const web = await openMockWeb("opensteer-large-transcript");
const screenshots: string[] = [];
const pageErrors: string[] = [];
const responsiveness = { initialMs: 0, appendPaintMs: [] as number[], composerPaintMs: 0 };

async function installFixture(context: BrowserContext, initial: TranscriptEntry[]) {
  // tsx names nested functions with a helper that the browser does not ship.
  await context.addInitScript("globalThis.__name = (value) => value;");
  await context.addInitScript(
    ({ entries, first, second }) => {
      let client: MockHostClient | undefined;
      const listeners = new Set<() => void>();
      const composerIdentities = new WeakMap<Element, number>();
      let nextComposerIdentity = 0;
      Object.defineProperty(window, "opensteerLargeTranscriptComposerIdentity", {
        value: (element: Element | null) => {
          if (!element) return null;
          let identity = composerIdentities.get(element);
          if (identity === undefined) {
            identity = ++nextComposerIdentity;
            composerIdentities.set(element, identity);
          }
          return identity;
        },
      });
      let base: TranscriptFixtureSnapshot | undefined;
      let projected: TranscriptFixtureSnapshot | undefined;
      const status = entries.some((entry) => entry.kind === "run" && entry.status === "running")
        ? "running"
        : "idle";
      const messages = entries.filter((entry) => entry.kind === "message").length;
      let current = entries;
      let showRequests = false;
      Object.defineProperty(window, "opensteerLargeTranscriptRequests", {
        value: (enabled: boolean) => {
          showRequests = enabled;
          base = undefined;
          for (const listener of listeners) listener();
        },
      });
      Object.defineProperty(window, "opensteerLargeTranscriptAppend", {
        value: (entry: TranscriptEntry) => {
          current = [...current, entry];
          base = undefined;
          for (const listener of listeners) listener();
        },
      });
      Object.defineProperty(window, "opensteerMock", {
        configurable: true,
        get: () => client,
        set(value: MockHostClient) {
          client = value;
          const read = value.getSnapshot;
          const subscribe = value.subscribe;
          Object.defineProperty(value, "subscribe", {
            value: (listener: () => void) => {
              listeners.add(listener);
              const dispose = subscribe(listener);
              return () => {
                listeners.delete(listener);
                dispose();
              };
            },
          });
          Object.defineProperty(value, "getSnapshot", {
            value: (): TranscriptFixtureSnapshot => {
              const next = read();
              if (next === base && projected) return projected;
              base = next;
              const ids = new Set([first, second]);
              const result: TranscriptFixtureSnapshot = {
                ...next,
                threads: next.threads.map((thread) =>
                  ids.has(thread.id)
                    ? {
                        ...thread,
                        status: showRequests && thread.id === first ? "waiting" : status,
                        pendingRequests: showRequests && thread.id === first ? 1 : 0,
                        inputQueuePaused: false,
                      }
                    : thread,
                ),
                runQueue: next.runQueue.filter((run) => !ids.has(run.threadId)),
                requests: {
                  ...next.requests,
                  [first]: showRequests ? (next.requests[first] ?? []) : [],
                  [second]: [],
                },
                waitingRequests: next.waitingRequests.filter(
                  ({ request }) =>
                    request.originatingThreadId === null ||
                    !ids.has(request.originatingThreadId) ||
                    (showRequests && request.originatingThreadId === first),
                ),
                inputQueues: {
                  ...next.inputQueues,
                  ...Object.fromEntries(
                    next.threads
                      .filter(({ id }) => ids.has(id))
                      .map(({ id }) => [
                        id,
                        { threadId: id as ThreadId, items: [], paused: false, steerRunId: null },
                      ]),
                  ),
                },
                transcripts: { ...next.transcripts, [first]: current, [second]: entries },
                transcriptWindows: {
                  ...next.transcriptWindows,
                  ...Object.fromEntries(
                    [...ids].map((threadId) => [
                      threadId,
                      {
                        threadId,
                        byteCount: 0,
                        hasMore: false,
                        itemCount: messages,
                        totalItems: messages,
                        nextBefore: null,
                      },
                    ]),
                  ),
                },
              };
              projected = result;
              return result;
            },
          });
        },
      });
    },
    { entries: initial, first: threadA, second: threadB },
  );
}

async function openTranscript(entries: TranscriptEntry[]) {
  const context = await web.browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.route(
    (url) => url.origin !== web.origin,
    (route) => route.fulfill({ status: 204, body: "" }),
  );
  await installFixture(context, entries);
  const page = await context.newPage();
  page.on("pageerror", (error) => pageErrors.push(error.message));
  return page;
}

async function settle(page: Page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all(
      document
        .getAnimations()
        .filter((animation) =>
          Number.isFinite(Number(animation.effect?.getComputedTiming().endTime)),
        )
        .map((animation) => animation.finished.catch(() => undefined)),
    );
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
  });
}

async function shownThread(page: Page, threadId: string) {
  // The router changes the URL before React finishes its deferred screen commit.
  // Wait for that task's rendered identity before measuring its viewport.
  await page.waitForFunction((id) => {
    const client = Reflect.get(window, "opensteerMock") as MockHostClient | undefined;
    const thread = client?.getSnapshot().threads.find((item) => item.id === id);
    return !!thread && document.querySelector(".conv-header__name")?.textContent === thread.title;
  }, threadId);
}

async function geometry(page: Page, newestMessageId = fixture.newestMessageId) {
  return page.evaluate((messageId) => {
    const selectors = [
      ".thread",
      ".thread__body",
      ".thread__conversation",
      ".transcript-scroll",
      ".transcript",
      ".composer-dock",
    ];
    const boxes = selectors.map((selector) => {
      const element = document.querySelector<HTMLElement>(selector);
      if (!element) throw new Error(`Missing ${selector}`);
      const rect = element.getBoundingClientRect();
      const css = getComputedStyle(element);
      return {
        selector,
        top: rect.top,
        bottom: rect.bottom,
        left: rect.left,
        right: rect.right,
        height: rect.height,
        width: rect.width,
        clientHeight: element.clientHeight,
        scrollHeight: element.scrollHeight,
        scrollTop: element.scrollTop,
        minHeight: css.minHeight,
        flexBasis: css.flexBasis,
        flexShrink: css.flexShrink,
        computedHeight: css.height,
        overflowY: css.overflowY,
        overflowAnchor: css.getPropertyValue("overflow-anchor"),
      };
    });
    const body = boxes[1]!;
    const scroller = boxes[3]!;
    const composer = boxes[5]!;
    const phoneSheet = !!document.querySelector(".thread--sheet-open");
    const owner = phoneSheet ? body : scroller;
    const scrollElement = document.querySelector(".transcript-scroll")!;
    const positioned = [...scrollElement.querySelectorAll<HTMLElement>("*")].filter(
      (element) => getComputedStyle(element).position === "absolute",
    );
    const escaped = positioned.filter(
      (element) => !element.offsetParent || !scrollElement.contains(element.offsetParent),
    );
    const newest = document.querySelector<HTMLElement>(
      `[data-message-id="${CSS.escape(messageId)}"]`,
    );
    const rect = newest?.getBoundingClientRect();
    const top = Math.max(0, body.top, scroller.top);
    // The scrollport extends behind the floating composer. Only the part
    // above the dock is readable and available to the jump button.
    const bottom = Math.min(innerHeight, body.bottom, scroller.bottom, composer.top);
    const center = document.elementFromPoint(
      (scroller.left + scroller.right) / 2,
      (top + bottom) / 2,
    );
    const jump = document.querySelector<HTMLElement>(".transcript__jump")?.getBoundingClientRect();
    const header = document.querySelector(".conv-header__name")?.textContent ?? null;
    const client = Reflect.get(window, "opensteerMock") as MockHostClient;
    const input = document.querySelector<HTMLElement>(".composer-dock [data-composer-input]");
    const composerIdentity = Reflect.get(window, "opensteerLargeTranscriptComposerIdentity") as (
      element: Element | null,
    ) => number | null;
    return {
      boxes,
      identity: {
        path: location.pathname,
        header,
        renderedThreadId:
          client.getSnapshot().threads.find((thread) => thread.title === header)?.id ?? null,
        composer: {
          instance: composerIdentity(input),
          placeholder:
            input?.getAttribute("aria-placeholder") ?? input?.dataset.placeholder ?? null,
          value: input?.textContent ?? null,
        },
      },
      documentHeight: document.documentElement.scrollHeight,
      viewportHeight: innerHeight,
      transcriptNodes: document.querySelector(".transcript")?.querySelectorAll("*").length ?? 0,
      positionedDescendants: positioned.length,
      escapedPositionedDescendants: escaped.length,
      escapedExamples: escaped.slice(0, 3).map((element) => ({
        className: element.className,
        text: element.textContent?.slice(0, 80),
        offsetParent: element.offsetParent?.className ?? null,
      })),
      newest: rect ? { top: rect.top, bottom: rect.bottom, height: rect.height } : null,
      newestVisible: !!rect && rect.bottom > top && rect.bottom <= bottom,
      bodyOverflow: body.scrollHeight - body.clientHeight,
      tailGap: owner.scrollHeight - owner.clientHeight - owner.scrollTop,
      overflowAnchor: owner.overflowAnchor,
      scrollOwner: phoneSheet ? ".thread__body" : ".transcript-scroll",
      composerOverlap: owner.bottom - composer.top,
      composerVisible: composer.top >= 0 && composer.bottom <= innerHeight + 1,
      center: center
        ? {
            tag: center.tagName,
            className: center.className,
            text: center.textContent?.slice(0, 160),
          }
        : null,
      jumpVisible: !!jump && jump.top >= top && jump.bottom <= bottom,
      scrollTop: scroller.scrollTop,
    };
  }, newestMessageId);
}

async function capture(page: Page, name: string) {
  const filename = path.join(directory, `${name}.png`);
  await page.screenshot({ path: filename, animations: "disabled" });
  screenshots.push(filename);
}

async function latest(page: Page, name: string, newestMessageId?: string) {
  await settle(page);
  const observed = await geometry(page, newestMessageId);
  await capture(page, name);
  expectThat(observed, observed.newestVisible, "newest reply is outside the clipping ancestors");
  expectThat(observed, observed.composerOverlap > 0, "the transcript stops above the composer");
  if (observed.scrollOwner === ".transcript-scroll")
    expectThat(
      observed,
      observed.bodyOverflow <= 1,
      "a text-only transcript expands the outer body",
    );
  expectThat(observed, observed.tailGap <= 2, "opening this task did not reach its latest content");
  expectThat(observed, observed.composerVisible, "the composer is outside the window");
  return observed;
}

// At the trace window boundary each new note displaces one above the viewport.
// The scroll height can stay constant even as the browser moves the reader up.
async function followRunningTask() {
  const runId = "run_00000000-0000-4000-8000-000000000001";
  const at = (n: number) => new Date(Date.UTC(2026, 9, 25, 0, 0, n)).toISOString();
  const note = (n: number, body: string): TranscriptEntry => ({
    kind: "message",
    messageKind: "assistant",
    id: `note-${n}`,
    runId,
    createdAt: at(n),
    author: { kind: "platform", cause: "synthetic fixture" },
    body,
  });
  const page = await openTranscript([
    {
      kind: "run",
      id: `run:${runId}`,
      runId,
      createdAt: at(0),
      status: "running",
      replyMessageId: null,
      error: null,
    },
    ...Array.from({ length: 31 }, (_, i) => note(i + 1, `Update ${i + 1}`)),
  ]);
  try {
    await page.goto(`${web.origin}/tasks/${threadA}`);
    await page.locator('[data-message-id="note-31"]').waitFor();
    await settle(page);
    await check("a running task opens at its latest reply before any new work", async () => {
      const initial = await geometry(page, "note-31");
      expectThat(
        initial,
        initial.tailGap <= 2 && initial.newestVisible && !initial.jumpVisible,
        "the running task opened behind its latest reply",
      );
      return initial;
    });
    let next = 32;
    const append = async (body: string) => {
      const entry = note(next++, body);
      await page.evaluate((value) => {
        const publish = Reflect.get(window, "opensteerLargeTranscriptAppend") as (
          entry: TranscriptEntry,
        ) => void;
        publish(value);
      }, entry);
      await page.locator(`[data-message-id="${entry.id}"]`).waitFor();
      await settle(page);
      return geometry(page, entry.id);
    };
    await check("a cold open follows a running task as older notes fold", async () => {
      const gaps = [];
      for (const body of ["One", "Two", "A longer update.\n\n".repeat(10), "Latest"]) {
        const { tailGap, newestVisible, jumpVisible } = await append(body);
        gaps.push({ tailGap, newestVisible, jumpVisible });
      }
      expectThat(
        { gaps },
        gaps.every((step) => step.tailGap <= 2 && step.newestVisible && !step.jumpVisible),
        "a saved reply left a stationary reader behind",
      );
      return { gaps };
    });

    // A constant scrollTop is wrong here. The note above the reader disappears
    // inside a single turn, so the surviving text must stay at the same height.
    const readEarlier = async () => {
      const target = page.locator('[data-message-id="note-24"]');
      await target.evaluate((element) => element.scrollIntoView({ block: "center" }));
      const jump = page.locator(".transcript__jump");
      await jump.waitFor();
      await settle(page);
      const before = await target.evaluate((element) => element.getBoundingClientRect().top);
      const { scrollOwner, tailGap } = await append("While reading earlier work");
      const after = await target.evaluate((element) => element.getBoundingClientRect().top);
      const observed = { scrollOwner, before, after, tailGap };
      expectThat(
        observed,
        Math.abs(after - before) <= 2 && tailGap > 100 && (await jump.count()) === 1,
        "folding an earlier note moved the one being read",
      );
      await page.locator(scrollOwner).evaluate((element) => {
        element.scrollTop = element.scrollHeight;
      });
      await jump.waitFor({ state: "detached" });
      const latest = await append("Back at the latest reply");
      expectThat(
        latest,
        latest.tailGap <= 2 && latest.newestVisible && latest.overflowAnchor === "none",
        "returning to the latest reply did not resume following",
      );
      return observed;
    };
    await check("desktop holds the same note as earlier work folds", readEarlier);
    await page
      .locator(".side-section--tabs .side-tab[data-place-key] .side-tab__main")
      .first()
      .click();
    await page.locator(".workspace--work").waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator(".thread__sheet-handle").click();
    await page.locator(".thread--sheet-open").waitFor();
    await settle(page);
    await check("the phone sheet holds the same note as earlier work folds", readEarlier);
  } finally {
    await page.context().close();
  }
}

async function showRequests(page: Page, enabled: boolean) {
  await page.evaluate((value) => {
    const show = Reflect.get(window, "opensteerLargeTranscriptRequests") as (
      enabled: boolean,
    ) => void;
    show(value);
  }, enabled);
  await settle(page);
}

async function requestReachable(page: Page, name: string) {
  await page.locator(".request-card").waitFor({ state: "attached" });
  await page.locator(".thread__body").evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await page.locator(".request-card .action-panel__content").evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await settle(page);
  const answer = page.locator(".thread").getByRole("button", { name: "Answer", exact: true });
  await answer.waitFor({ state: "attached" });
  const answerRect = await answer.boundingBox();
  const lastOption = page
    .locator(".request-card")
    .getByRole("checkbox")
    .or(page.locator(".request-card").getByRole("radio"))
    .last();
  await lastOption.waitFor({ state: "attached" });
  const lastOptionRect = await lastOption.boundingBox();
  const observed = {
    ...(await geometry(page)),
    request: await page.locator(".request-card").evaluate(
      (card, { answerBox, optionBox }) => {
        const body = card.closest(".thread__body")!;
        const thread = card.closest(".thread")!;
        const content = card.querySelector<HTMLElement>(".action-panel__content");
        const viewport = body.getBoundingClientRect();
        const threadRect = thread.getBoundingClientRect();
        const contentRect = content?.getBoundingClientRect();
        const stack = card.closest<HTMLElement>(".request-stack")!;
        const answerInBody = !!card.querySelector(".composer__answer");
        const answerClipTop = answerInBody ? viewport.top : Math.max(0, threadRect.top);
        const answerClipBottom = answerInBody
          ? Math.min(viewport.bottom, innerHeight)
          : Math.min(threadRect.bottom, innerHeight);
        const optionClipTop = Math.max(viewport.top, contentRect?.top ?? viewport.top);
        const optionClipBottom = Math.min(
          viewport.bottom,
          contentRect?.bottom ?? viewport.bottom,
          innerHeight,
        );
        return {
          height: stack.scrollHeight,
          answerVisible:
            !!answerBox &&
            answerBox.y >= answerClipTop - 1 &&
            answerBox.y + answerBox.height <= answerClipBottom + 1,
          lastOptionVisible:
            !!optionBox &&
            optionBox.y >= optionClipTop - 1 &&
            optionBox.y + optionBox.height <= optionClipBottom + 1,
        };
      },
      { answerBox: answerRect, optionBox: lastOptionRect },
    ),
  };
  await capture(page, name);
  expectThat(
    observed,
    observed.bodyOverflow > 0,
    "the long request did not exercise outer scrolling",
  );
  expectThat(
    observed,
    observed.request.answerVisible &&
      observed.request.lastOptionVisible &&
      observed.composerVisible,
    "the request's Answer, last option, or composer is unreachable",
  );
  if (observed.scrollOwner === ".transcript-scroll")
    expectThat(
      observed,
      observed.boxes[1]!.scrollHeight <=
        observed.request.height + observed.boxes[2]!.clientHeight + 2,
      "transcript overflow leaked into the request scroll area",
    );
  return observed;
}

try {
  await check("synthetic incident retains the observed volume", async () => {
    const observed = fixture.counts;
    expectThat(
      observed,
      observed.entries === 5738 &&
        observed.messages === 1084 &&
        observed.tools === 1078 &&
        observed.runs === 188,
      "fixture no longer matches the incident's counts",
    );
    expectThat(observed, observed.bytes >= 7 * 1024 * 1024, "fixture is smaller than the incident");
    return observed;
  });
  const page = await openTranscript(fixture.entries);
  await page.goto(`${web.origin}/tasks/${threadA}`);
  await shownThread(page, threadA);
  await page
    .locator(`[data-message-id="${fixture.newestMessageId}"]`)
    .waitFor({ state: "attached" });
  await settle(page);
  responsiveness.initialMs = await page.evaluate(() => performance.now());
  await check("the overnight transcript initially paints within five seconds", async () => {
    const observed = { initialMs: responsiveness.initialMs, limitMs: 5_000 };
    expectThat(
      observed,
      observed.initialMs <= observed.limitMs,
      "initial transcript paint exceeded five seconds",
    );
    return observed;
  });
  await check("large task opens on its visible latest reply", () => latest(page, "wide-latest"));

  await page
    .locator(".side-section--tabs .side-tab[data-place-key] .side-tab__main")
    .first()
    .click();
  await page.locator(".workspace--work").waitFor();
  await check("narrow desktop Work panel has visible transcript and input", async () => {
    const observed = await latest(page, "narrow-work-latest");
    expectThat(
      observed,
      observed.boxes[0]!.width <= 500,
      "journey did not open a narrow Work panel",
    );
    return observed;
  });

  await check("scrolling the outer body cannot turn a text-only task blank", async () => {
    try {
      await page.locator(".thread__body").evaluate((element) => {
        element.scrollTop = 500;
      });
      await settle(page);
      const observed = await geometry(page);
      await capture(page, "outer-scroll-attempt");
      expectThat(
        observed,
        observed.boxes[1]!.scrollTop <= 1 && observed.newestVisible,
        "outer scrolling displaced the transcript into blank space",
      );
      return observed;
    } finally {
      // Start the following independent journey at the same visible place, even on the broken build.
      await page.locator(".thread__body").evaluate((element) => {
        element.scrollTop = 0;
      });
    }
  });

  await check("typing in the large task paints its controlled value within 250ms", async () => {
    const composer = page.locator(".composer-dock").getByRole("textbox", {
      name: "Message",
      exact: true,
    });
    await page.evaluate(() => {
      const input = document.querySelector<HTMLElement>(".composer-dock [data-composer-input]")!;
      const timing = new Promise<{ elapsedMs: number; value: string }>((resolve) => {
        let started = false;
        const measure = () => {
          if (started) return;
          started = true;
          const start = performance.now();
          requestAnimationFrame(() =>
            requestAnimationFrame(() =>
              resolve({ elapsedMs: performance.now() - start, value: input.textContent ?? "" }),
            ),
          );
        };
        input.addEventListener("beforeinput", measure, { once: true, capture: true });
        input.addEventListener("input", measure, { once: true, capture: true });
      });
      Object.assign(window, { opensteerComposerTiming: timing });
    });
    await composer.fill("Continue the overnight task");
    const observed = await page.evaluate(
      () =>
        Reflect.get(window, "opensteerComposerTiming") as Promise<{
          elapsedMs: number;
          value: string;
        }>,
    );
    responsiveness.composerPaintMs = observed.elapsedMs;
    await composer.fill("");
    expectThat(
      observed,
      observed.value === "Continue the overnight task" && observed.elapsedMs <= 250,
      "composer input exceeded 250ms or lost its value",
    );
    return observed;
  });

  let savedTop = 0;
  await check("reading earlier work keeps the jump control in the panel", async () => {
    await page.locator(".transcript-scroll").evaluate((element) => {
      element.scrollTop = Math.max(0, element.scrollHeight - element.clientHeight - 900);
    });
    await page.locator(".transcript__jump").waitFor({ state: "attached" });
    await settle(page);
    const observed = await geometry(page);
    savedTop = observed.scrollTop;
    await capture(page, "reading-earlier");
    expectThat(
      observed,
      observed.tailGap > 100 && observed.jumpVisible,
      "earlier reading or the jump control is not visible",
    );
    return observed;
  });

  await page.locator(`.side-task[data-thread-id="${threadB}"] .side-task__main`).click();
  await page.waitForURL(`**/tasks/${threadB}*`);
  await shownThread(page, threadB);
  await check("opening B after reading up in A starts at B's latest", () =>
    latest(page, "other-task-latest"),
  );
  await page.locator(`.side-task[data-thread-id="${threadA}"] .side-task__main`).click();
  await page.waitForURL(`**/tasks/${threadA}*`);
  await shownThread(page, threadA);
  await check("returning to A restores its earlier reading position", async () => {
    await settle(page);
    const observed = { ...(await geometry(page)), savedTop };
    await capture(page, "return-to-earlier");
    expectThat(
      observed,
      Math.abs(observed.scrollTop - savedTop) <= 2 && observed.tailGap > 100,
      "A's reading position was lost",
    );
    return observed;
  });

  const append = async (suffix: string) => {
    const final = fixture.entries.find((entry) => entry.id === fixture.newestMessageId);
    if (!final || final.kind !== "message") throw new Error("Missing synthetic final reply");
    const entry = {
      ...final,
      id: `latest-${suffix}`,
      runId: null,
      sequence: String(7005 + Number(suffix)),
      body: `Live update ${suffix}: the newest synthetic reply.`,
    };
    const paintMs = await page.evaluate(async (value) => {
      const publish = Reflect.get(window, "opensteerLargeTranscriptAppend") as (
        entry: TranscriptEntry,
      ) => void;
      const start = performance.now();
      publish(value);
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
      return performance.now() - start;
    }, entry);
    responsiveness.appendPaintMs.push(paintMs);
    await settle(page);
    return entry.id;
  };
  await check("live work does not pull an earlier reader to the tail", async () => {
    const before = await geometry(page);
    await append("1");
    const observed = { ...(await geometry(page)), before: before.scrollTop };
    expectThat(
      observed,
      Math.abs(observed.scrollTop - before.scrollTop) <= 2,
      "new work stole the reader's position",
    );
    return observed;
  });
  await check("jump to latest is reachable and follows later live work", async () => {
    const before = await geometry(page);
    expectThat(before, before.jumpVisible, "jump button is outside the panel");
    await page.locator(".transcript__jump").click();
    const messageId = await append("2");
    return latest(page, "live-tail", messageId);
  });
  await page.reload();
  await shownThread(page, threadA);
  await page
    .locator(`[data-message-id="${fixture.newestMessageId}"]`)
    .waitFor({ state: "attached" });
  await check("reloading a large task opens its latest content", () =>
    latest(page, "reload-latest"),
  );
  await page.setViewportSize({ width: 1100, height: 650 });
  await check("a smaller desktop window keeps latest content and input visible", () =>
    latest(page, "short-window-latest"),
  );
  await check("each live append paints within 250ms", async () => {
    const observed = { appendPaintMs: responsiveness.appendPaintMs, limitMs: 250 };
    expectThat(
      observed,
      observed.appendPaintMs.length === 2 &&
        observed.appendPaintMs.every((elapsed) => elapsed <= observed.limitMs),
      "a live append exceeded 250ms",
    );
    return observed;
  });
  await showRequests(page, true);
  await check("a tall request still scrolls to Answer above the desktop composer", () =>
    requestReachable(page, "desktop-request"),
  );
  await showRequests(page, false);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator(".thread__sheet-handle").click();
  await page.locator(".thread--sheet-open").waitFor();
  await check("the phone sheet keeps one scroll owner and its newest reply", async () => {
    const observed = await latest(page, "phone-latest");
    expectThat(
      observed,
      observed.scrollOwner === ".thread__body" &&
        observed.boxes[3]!.overflowY === "visible" &&
        observed.boxes[3]!.scrollTop === 0,
      "phone sheet acquired a nested transcript scroller",
    );
    return observed;
  });
  await showRequests(page, true);
  await check("the phone sheet scrolls its long request to Answer with input pinned", () =>
    requestReachable(page, "phone-request"),
  );
  await page.context().close();
  await followRunningTask();
  await check("the large transcript raises no browser errors", async () => {
    expectThat({ pageErrors }, pageErrors.length === 0, "browser errors occurred");
    return { pageErrors };
  });
} catch (error) {
  abort(error);
} finally {
  await web.close();
  await finishJourney(directory, checks, {
    fixture: fixture.counts,
    screenshots,
    pageErrors,
    responsiveness,
  });
}
