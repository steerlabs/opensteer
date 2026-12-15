/**
 * A picture of every way a task's transcript reads, in real Chromium with the
 * production renderer and the mock Host: one scene per kind of turn, at a
 * desktop and a phone width, settled and under way.
 *
 * It asserts nothing; it is what a person reads before and after changing how
 * the transcript is drawn. Screenshots go under
 * OPENSTEER_TRANSCRIPT_GALLERY_DIR.
 */
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TranscriptFixtureSnapshot, TranscriptEntry } from "@opensteer/client/host";
import type { MockHostClient } from "@opensteer/client/mock";
import { toolCallStep } from "@opensteer/protocol";
import type { BrowserContext, Page } from "playwright-core";
import { openMockWeb } from "./mock-web-journey.js";

const directory = path.resolve(
  process.env.OPENSTEER_TRANSCRIPT_GALLERY_DIR ??
    path.join(tmpdir(), "opensteer-transcript-gallery"),
);
const only = process.env.OPENSTEER_TRANSCRIPT_GALLERY_SCENES?.split(",").filter(Boolean) ?? null;
const threadId = "thr_00000000-0000-4000-8000-000000000002";
const title = "Fix the checkout total on mobile";
await mkdir(directory, { recursive: true });

const id = (prefix: string, number: number) =>
  `${prefix}_00000000-0000-4000-8000-${number.toString().padStart(12, "0")}`;
const viewer = "usr_0192f4a1-0000-4000-8000-000000000001";
const runId = id("run", 1);
let clock = 0;
/** The scenes happen just before the pictures, so a live turn's clock reads as it would. */
const origin = Date.now() - 3 * 60_000;
const at = (seconds: number) => new Date(origin + seconds * 1_000).toISOString();
/** Each entry happens a few seconds after the one before it. */
const tick = (seconds = 4) => {
  clock += seconds;
  return at(clock);
};
let serial = 0;
const next = () => (serial += 1);

/** What the person said; given the Run, a message that joined it while it ran. */
const human = (body: string, joined: string | null = null) => ({
  author: { displayName: "Alex", kind: "human", principalId: `user:${viewer}`, userId: viewer },
  body,
  createdAt: tick(),
  id: id("msg", next()),
  kind: "message",
  messageKind: "input",
  runId: joined,
});
const agent = { displayName: title, kind: "agent", runId, threadId };
const say = (body: string, extra: Record<string, unknown> = {}) => ({
  author: agent,
  body,
  createdAt: tick(),
  id: id("msg", next()),
  kind: "message",
  messageKind: "assistant",
  runId,
  ...extra,
});
const think = (text: string, seconds = 6, extra: Record<string, unknown> = {}) => {
  const createdAt = tick();
  return {
    completedAt: tick(seconds),
    createdAt,
    id: `reasoning:${runId}:block-${next()}`,
    kind: "reasoning",
    runId,
    state: "done",
    text,
    ...extra,
  };
};
type ToolState = "declined" | "done" | "failed" | "running" | "stopped";
const call = (
  tool: { name: string; namespace: string },
  args: Record<string, unknown>,
  {
    output = "",
    seconds = 2,
    state = "done" as ToolState,
    streamText = "",
  }: { output?: string; seconds?: number; state?: ToolState; streamText?: string } = {},
) => {
  const createdAt = tick();
  const callId = `call-${next()}`;
  const settled = state !== "running";
  return {
    arguments: args,
    callId,
    createdAt,
    ...(settled ? { completedAt: tick(seconds) } : {}),
    id: `tool:${runId}:${callId}`,
    integration: null,
    isError: state === "failed",
    kind: "tool",
    output: settled ? { text: output } : undefined,
    runId,
    state,
    step: toolCallStep({
      tool,
      arguments: args,
      integration: null,
      ...(settled
        ? { output: { text: output }, isError: state === "failed", declined: state === "declined" }
        : {}),
    }),
    streamText,
    tool,
  };
};
const claude = (name: string) => ({ name, namespace: "claude" });
const opensteer = (name: string) => ({ name, namespace: "opensteer" });
const codex = (name: string) => ({ name, namespace: "functions" });
const run = (status: string, replyMessageId: string | null = null, extra = {}) => ({
  createdAt: at(2),
  startedAt: at(2),
  ...(status === "running" ? {} : { endedAt: tick() }),
  error:
    status === "failed"
      ? { code: "engine_failed", message: "The engine stopped responding.", retryable: true }
      : null,
  id: `run:${runId}`,
  kind: "run",
  replyMessageId,
  runId,
  status,
  ...extra,
});
/** A background task the Run started, still running. */
const task = (taskTitle: string, progress: string) => ({
  completedAt: null,
  createdAt: tick(),
  effort: null,
  id: `node:${id("nod", next())}`,
  kind: "node",
  model: null,
  nodeId: id("nod", serial),
  nodeKind: "task",
  originCallId: null,
  parentNodeId: null,
  phaseIndex: null,
  phases: [],
  progress,
  prompt: null,
  result: null,
  runId,
  status: "running",
  stopSupported: true,
  title: taskTitle,
});
const place = (site: string, pageTitle: string, tab: string) => ({
  createdAt: tick(1),
  id: `place:${next()}`,
  kind: "place",
  runId,
  site,
  tabId: tab,
  title: pageTitle,
});

const answer =
  "**Fixed.** The mobile total was reading the pre-discount subtotal.\n\n" +
  "- `apps/shop/src/cart/total.ts` now applies discounts before tax\n" +
  "- Added a regression test for a 20% coupon on a $49.00 cart\n\n" +
  "```ts\nexport const total = (cart: Cart) => tax(discounted(cart));\n```\n\n" +
  "All 214 tests pass. The fix is on `fix/mobile-total`.";

interface Scene {
  readonly entries: readonly unknown[];
  readonly name: string;
  /** Rows to open before the picture, by accessible name. */
  readonly open?: readonly string[];
  /** Requests waiting on the reader, docked on the composer: the picture is the whole page. */
  readonly requests?: readonly unknown[];
  readonly working?: boolean;
}

/** A Request this task's Run asks the reader, pending. */
const ask = (fields: Record<string, unknown>) => ({
  callId: `call-${next()}`,
  cancellationReason: null,
  createdAt: tick(),
  id: id("req", next()),
  mode: "live",
  originatingNodeId: null,
  originatingOccurrenceId: null,
  originatingRunId: runId,
  originatingThreadId: threadId,
  requestedBy: viewer,
  requiredActor: "requester",
  resolvedAt: null,
  resolvedBy: null,
  response: null,
  status: "pending",
  ...fields,
});
const couponQuestion = () =>
  ask({
    kind: "person.question",
    payload: { kind: "person.question" },
    presentation: {
      kind: "form",
      title: "Which discount should apply first when a cart has two coupons?",
      detail:
        "The desktop path applies the larger one first; mobile applies them in the order entered. Either is a one-line change in `total.ts`.",
      fields: [
        {
          choices: [
            { label: "The larger one", value: "larger", description: "What desktop does today" },
            { label: "In the order entered", value: "order", description: "What mobile does" },
            { label: "Only one coupon per cart", value: "one" },
          ],
          custom: true,
          id: "question_1",
          multiSelect: false,
          prompt: "Which discount should apply first when a cart has two coupons?",
          secret: false,
        },
      ],
    },
  });
const migrationApproval = () =>
  ask({
    kind: "harness.approval",
    payload: { kind: "harness.approval" },
    presentation: {
      kind: "choice",
      title: "Run the migration on the production database?",
      detail: "pnpm --filter shop db:migrate --env production",
      risk: "high",
      options: [
        { id: "allow", label: "Allow once", hint: "allow-once" },
        { id: "reject", label: "Reject", hint: "reject-once" },
      ],
    },
  });

function scene(name: string, build: () => Omit<Scene, "name">): Scene {
  clock = 0;
  serial = 0;
  return { name, ...build() };
}

/** A coding turn as Claude reports it: thinking, reads, searches, an edit, a failed command. */
const codingWork = () => [
  think(
    "The total on mobile is wrong only when a coupon is applied. I should find where the cart total is computed and compare the mobile and desktop paths.",
  ),
  call(claude("Grep"), { pattern: "cartTotal", path: "apps/shop/src" }, { output: "4 matches" }),
  call(claude("Read"), { file_path: "apps/shop/src/cart/total.ts" }, { output: "export const…" }),
  call(
    claude("Read"),
    { file_path: "apps/shop/src/cart/mobile-summary.tsx" },
    { output: "export function…" },
  ),
  call(claude("Glob"), { pattern: "apps/shop/src/cart/**/*.test.ts" }, { output: "3 files" }),
  say(
    "The mobile summary computes its own total from the subtotal. I'll route it through `total()`.",
  ),
  think("Discounts must apply before tax. The desktop path already does this in total.ts."),
  call(
    claude("Edit"),
    {
      file_path: "apps/shop/src/cart/mobile-summary.tsx",
      old_string: "subtotal + tax(subtotal)",
      new_string: "total(cart)",
    },
    { output: "Edited" },
  ),
  call(
    claude("Bash"),
    { command: "pnpm --filter shop test cart", description: "Run the cart tests" },
    {
      output: "FAIL src/cart/total.test.ts\n  expected 41.16, received 41.2\n1 failed, 213 passed",
      seconds: 14,
      state: "failed",
    },
  ),
  call(
    claude("Edit"),
    {
      file_path: "apps/shop/src/cart/total.ts",
      old_string: "round(x, 1)",
      new_string: "round(x, 2)",
    },
    { output: "Edited" },
  ),
  call(
    claude("Bash"),
    { command: "pnpm --filter shop test cart", description: "Run the cart tests" },
    { output: "214 passed", seconds: 12 },
  ),
];

const scenes: Scene[] = [
  scene("coding-settled", () => {
    const work = codingWork();
    const reply = say(answer);
    return {
      entries: [
        human("The checkout total is wrong on mobile when I use a coupon. Can you fix it?"),
        ...work,
        reply,
        run("completed", reply.id),
      ],
    };
  }),
  scene("coding-settled-open", () => {
    const work = codingWork();
    const reply = say(answer);
    return {
      entries: [
        human("The checkout total is wrong on mobile when I use a coupon. Can you fix it?"),
        ...work,
        reply,
        run("completed", reply.id),
      ],
      open: ["View activity"],
    };
  }),
  scene("coding-live-tool", () => ({
    entries: [
      human("The checkout total is wrong on mobile when I use a coupon. Can you fix it?"),
      ...codingWork().slice(0, 8),
      call(
        claude("Bash"),
        { command: "pnpm --filter shop test cart", description: "Run the cart tests" },
        { state: "running", streamText: "RUN  v3.2.4\n ✓ src/cart/discount.test.ts (12)\n" },
      ),
      run("running"),
    ],
    working: true,
  })),
  scene("coding-live-thinking", () => ({
    entries: [
      human("The checkout total is wrong on mobile when I use a coupon. Can you fix it?"),
      ...codingWork().slice(0, 5),
      think(
        "**Comparing the two code paths**\n\nThe desktop summary calls total(cart) but the mobile one inlines the arithmetic, so the coupon is",
        0,
        { state: "streaming", completedAt: null },
      ),
      run("running"),
    ],
    working: true,
  })),
  scene("live-writing", () => ({
    entries: [
      human("The checkout total is wrong on mobile when I use a coupon. Can you fix it?"),
      ...codingWork(),
      say("**Fixed.** The mobile total was reading the pre-discount", { streaming: true }),
      run("running"),
    ],
    working: true,
  })),
  scene("live-starting", () => ({
    entries: [human("The checkout total is wrong on mobile. Can you fix it?"), run("running")],
    working: true,
  })),
  scene("codex-settled-open", () => {
    const reply = say(answer);
    return {
      entries: [
        human("The checkout total is wrong on mobile when I use a coupon. Can you fix it?"),
        think(
          "**Locating the total computation**\n\nI need to find where the cart total is derived for the mobile summary.",
        ),
        call(codex("exec_command"), { cmd: "rg -n cartTotal apps/shop/src" }, { output: "4 hits" }),
        call(
          codex("exec_command"),
          { cmd: "sed -n 1,80p apps/shop/src/cart/total.ts" },
          { output: "export const total…" },
        ),
        say("I found the mobile path; it skips the discount. Patching it now."),
        think("**Patching the mobile summary**\n\nRoute through total(cart) so both paths agree."),
        call(
          codex("apply_patch"),
          {
            input:
              "*** Begin Patch\n*** Update File: apps/shop/src/cart/mobile-summary.tsx\n@@\n-  subtotal + tax(subtotal)\n+  total(cart)\n*** End Patch",
          },
          {
            output:
              "Success. Updated the following files:\nM apps/shop/src/cart/mobile-summary.tsx",
          },
        ),
        call(
          codex("exec_command"),
          { cmd: "pnpm --filter shop test cart" },
          { output: "214 passed", seconds: 11 },
        ),
        reply,
        run("completed", reply.id),
      ],
      open: ["View activity"],
    };
  }),
  scene("browser-web-open", () => {
    const westElm = id("tab", 1);
    const ikea = id("tab", 2);
    const reply = say(
      "The **Oak side table** is cheapest at West Elm ($189). IKEA has a similar one for $129, but it is out of stock until November.",
    );
    return {
      entries: [
        human("Find the best price for an oak side table and tell me where to buy it."),
        think("I'll search the web first, then check the two most likely stores directly."),
        call(claude("WebSearch"), { query: "oak side table price" }, { output: "10 results" }),
        call(
          claude("WebFetch"),
          { url: "https://www.wirecutter.com/reviews/best-side-tables/" },
          { output: "…" },
        ),
        say("Wirecutter's pick is West Elm's. I'll check its price against IKEA's."),
        place(
          "https://www.westelm.com/products/oak-side-table",
          "Oak Side Table | West Elm",
          westElm,
        ),
        call(
          opensteer("browser_use"),
          {
            code: 'const page = await newPage("https://www.westelm.com/products/oak-side-table");\nprint(await page.title());',
          },
          { output: "Opened" },
        ),
        call(
          opensteer("browser_use"),
          { code: 'print(await page.locator("[data-price]").innerText());', tabId: westElm },
          { output: "Oak Side Table $189" },
        ),
        place("https://www.ikea.com/us/en/p/oak-side-table", "LISTERBY Side table - IKEA", ikea),
        call(
          opensteer("browser_use"),
          {
            code: 'const page = await newPage("https://www.ikea.com/us/en/p/oak-side-table");\nprint(await page.title());',
          },
          { output: "Opened" },
        ),
        call(
          opensteer("browser_use"),
          {
            code: 'await page.getByRole("button", { name: "Check stock" }).click();',
            tabId: ikea,
          },
          { output: "Timed out waiting for selector", state: "failed" },
        ),
        call(
          opensteer("browser_use"),
          { code: 'print(await page.locator("[data-price]").innerText());', tabId: ikea },
          { output: "Out of stock until November" },
        ),
        reply,
        run("completed", reply.id),
      ],
      open: ["View activity"],
    };
  }),
  // What a reader opens: a group, a failed step's command and output, a thought.
  scene("coding-group-open", () => {
    const reply = say(answer);
    return {
      entries: [
        human("The checkout total is wrong on mobile when I use a coupon. Can you fix it?"),
        ...codingWork(),
        reply,
        run("completed", reply.id),
      ],
      open: ["View activity", "Edited 2 files"],
    };
  }),
  scene("coding-step-open", () => {
    const reply = say(answer);
    return {
      entries: [
        human("The checkout total is wrong on mobile when I use a coupon. Can you fix it?"),
        ...codingWork(),
        reply,
        run("completed", reply.id),
      ],
      open: ["View activity", "Edited 2 files", "test cart\\s*failed"],
    };
  }),
  scene("coding-thought-open", () => {
    const reply = say(answer);
    return {
      entries: [
        human("The checkout total is wrong on mobile when I use a coupon. Can you fix it?"),
        ...codingWork(),
        reply,
        run("completed", reply.id),
      ],
      open: ["View activity", "Searched code", "The total on mobile"],
    };
  }),
  // A live turn whose last word is written and whose next step has not begun: the thinking tail.
  scene("live-tail", () => ({
    entries: [
      human("The checkout total is wrong on mobile when I use a coupon. Can you fix it?"),
      ...codingWork().slice(0, 5),
      say(
        "The mobile summary computes its own total from the subtotal. I'll route it through `total()`.",
      ),
      run("running"),
    ],
    working: true,
  })),
  // The live row, opened: the stretch under way lists its rows and follows them.
  scene("live-group-open", () => ({
    entries: [
      human("The checkout total is wrong on mobile when I use a coupon. Can you fix it?"),
      ...codingWork().slice(0, 8),
      call(
        claude("Bash"),
        { command: "pnpm --filter shop test cart", description: "Run the cart tests" },
        { state: "running", streamText: "RUN  v3.2.4\n" },
      ),
      run("running"),
    ],
    open: ["Run the cart tests"],
    working: true,
  })),
  scene("only-thinking", () => {
    const reply = say("Rounding to two places is the right call here; cents are the unit.");
    return {
      entries: [
        human("Should totals round to one or two decimal places?"),
        think(
          "Currency amounts are in cents, so two decimal places. One place would lose a cent on most carts.",
          9,
        ),
        reply,
        run("completed", reply.id),
      ],
    };
  }),
  scene("failed-run", () => ({
    entries: [
      human("The checkout total is wrong on mobile when I use a coupon. Can you fix it?"),
      ...codingWork().slice(0, 5),
      run("failed"),
    ],
  })),
  scene("interrupted-run", () => ({
    entries: [
      human("The checkout total is wrong on mobile when I use a coupon. Can you fix it?"),
      ...codingWork().slice(0, 6),
      run("interrupted"),
    ],
  })),
  // Waiting on the person: its words say so, still, and the stretch it did is one closed group.
  // What the Run asks docks on the composer: a question with options, a risky approval, and
  // the request folded to one line while what runs now is open above it.
  scene("request-question", () => ({
    entries: [
      human("The checkout total is wrong on mobile when I use a coupon. Can you fix it?"),
      ...codingWork().slice(0, 5),
      run("waiting"),
    ],
    requests: [couponQuestion()],
    working: true,
  })),
  scene("request-approval-risk", () => ({
    entries: [
      human("Ship the total fix, migration included."),
      ...codingWork().slice(0, 5),
      run("waiting"),
    ],
    requests: [migrationApproval()],
    working: true,
  })),
  scene("request-folded", () => ({
    entries: [
      human("Fix the total, then keep the nightly build watched."),
      ...codingWork().slice(0, 5),
      task("Watch the nightly build", "Waiting for the build to start"),
      run("waiting"),
    ],
    open: ["1 command"],
    requests: [couponQuestion(), migrationApproval()],
    working: true,
  })),
  scene("waiting-for-you", () => ({
    entries: [
      human("The checkout total is wrong on mobile when I use a coupon. Can you fix it?"),
      ...codingWork().slice(0, 5),
      run("waiting"),
    ],
    working: true,
  })),
  // The Run is over; a task it started runs on in the background.
  scene("background-run", () => ({
    entries: [
      human("Fix the total, then keep the nightly build watched."),
      ...codingWork().slice(0, 5),
      say("The fix is in. I'll keep an eye on the nightly build in the background."),
      task("Watch the nightly build", "Waiting for the build to start"),
      run("running", null, { background: true }),
    ],
    working: true,
  })),
  // A message joined the Run while it worked: what came after it has its own clock.
  scene("steered", () => ({
    entries: [
      human("The checkout total is wrong on mobile when I use a coupon. Can you fix it?"),
      ...codingWork().slice(0, 6),
      human("Use two decimal places, not one.", runId),
      think("Two decimal places, then. The rounding lives in total.ts."),
      call(
        claude("Edit"),
        {
          file_path: "apps/shop/src/cart/total.ts",
          old_string: "round(x, 1)",
          new_string: "round(x, 2)",
        },
        { output: "Edited" },
      ),
      call(
        claude("Bash"),
        { command: "pnpm --filter shop test cart", description: "Run the cart tests" },
        { state: "running", streamText: "RUN  v3.2.4\n" },
      ),
      run("running"),
    ],
    working: true,
  })),
  scene("silent-run", () => ({
    entries: [
      human("Run the cart tests."),
      call(claude("Bash"), { command: "pnpm --filter shop test cart" }, { output: "214 passed" }),
      run("completed", null),
    ],
  })),
];

const web = await openMockWeb("opensteer-transcript-gallery");
const pageErrors: string[] = [];

async function installFixture(
  context: BrowserContext,
  entries: readonly unknown[],
  working: boolean,
  requests: readonly unknown[] = [],
) {
  // tsx names nested functions with a helper that the browser does not ship.
  await context.addInitScript("globalThis.__name = (value) => value;");
  await context.addInitScript(
    ({ entries, requests, threadId, title, working }) => {
      let client: MockHostClient | undefined;
      let base: TranscriptFixtureSnapshot | undefined;
      let projected: TranscriptFixtureSnapshot | undefined;
      Object.defineProperty(window, "opensteerMock", {
        configurable: true,
        get: () => client,
        set(value: MockHostClient) {
          client = value;
          Object.defineProperty(value, "loadEarlierTranscript", { value: async () => true });
          const read = value.getSnapshot;
          Object.defineProperty(value, "getSnapshot", {
            value: (): TranscriptFixtureSnapshot => {
              const next = read()!;
              if (next === base && projected) return projected;
              base = next;
              const patch = <T extends { readonly id: string }>(thread: T): T =>
                thread.id === threadId
                  ? {
                      ...thread,
                      title,
                      status: working ? "running" : "idle",
                      pendingRequests: requests.length,
                      inputQueuePaused: false,
                    }
                  : thread;
              const patchList = <
                L extends { readonly entries: readonly { thread: { id: string } }[] },
              >(
                list: L | null,
              ): L | null =>
                list && {
                  ...list,
                  entries: list.entries.map((entry) => ({ ...entry, thread: patch(entry.thread) })),
                };
              projected = {
                ...next,
                threads: next.threads.map(patch),
                tasks: patchList(next.tasks),
                activeTasks: next.activeTasks.map((entry) => ({
                  ...entry,
                  thread: patch(entry.thread),
                })),
                requests: { ...next.requests, [threadId]: requests as never },
                waitingRequests: next.waitingRequests.filter(
                  ({ request }) => request.originatingThreadId !== threadId,
                ),
                transcripts: {
                  ...next.transcripts,
                  [threadId]: entries as unknown as TranscriptEntry[],
                },
              };
              return projected;
            },
          });
        },
      });
    },
    { entries, requests, threadId, title, working },
  );
}

const viewports = {
  desktop: { width: 1280, height: 900 },
  phone: { width: 390, height: 844 },
} as const;

async function shoot(page: Page, name: string, whole = false) {
  const column = page.locator(".transcript").first();
  await page.waitForTimeout(350);
  const file = path.join(directory, `${name}.png`);
  if (!whole && (await column.count()) > 0) await column.screenshot({ path: file });
  else await page.screenshot({ path: file });
}

try {
  for (const item of scenes) {
    if (only && !only.includes(item.name)) continue;
    for (const [device, viewport] of Object.entries(viewports)) {
      const context = await web.browser.newContext({ viewport, deviceScaleFactor: 2 });
      await installFixture(context, item.entries, item.working === true, item.requests);
      const page = await context.newPage();
      page.setDefaultTimeout(5_000);
      page.on("pageerror", (error) => pageErrors.push(`${item.name}: ${error.message}`));
      await page.goto(`${web.origin}/tasks/${threadId}`);
      await page.locator("[data-message-id]").first().waitFor();
      for (const label of item.open ?? []) {
        const control = page.getByRole("button", { name: new RegExp(label, "u") }).first();
        if ((await control.count()) > 0) await control.click();
        await page.waitForTimeout(120);
      }
      await shoot(page, `${item.name}.${device}`, item.requests !== undefined);
      await context.close();
    }
  }
  // The mock Host's own tasks: subagents, Computer use, apps and Requests as it seeds them.
  if (!only || only.includes("mock")) {
    for (const [device, viewport] of Object.entries(viewports)) {
      const context = await web.browser.newContext({ viewport, deviceScaleFactor: 2 });
      await context.addInitScript("globalThis.__name = (value) => value;");
      const page = await context.newPage();
      page.setDefaultTimeout(5_000);
      page.on("pageerror", (error) => pageErrors.push(`mock: ${error.message}`));
      await page.goto(web.origin);
      await page.waitForFunction(() => "opensteerMock" in window && window.opensteerMock);
      const threads = await page.evaluate(() => {
        const mock = (window as unknown as { opensteerMock: MockHostClient }).opensteerMock;
        const snapshot = mock.getSnapshot()!;
        return snapshot.threads
          .filter((thread) => (snapshot.transcripts[thread.id]?.length ?? 0) > 0)
          .map((thread) => ({ id: thread.id, title: thread.title }));
      });
      for (const [index, thread] of threads.entries()) {
        // The mock Host mints its ids on load, so the app is walked, not reloaded.
        await page.evaluate((target) => {
          window.history.pushState({}, "", target);
          window.dispatchEvent(new PopStateEvent("popstate"));
        }, `/tasks/${thread.id}`);
        await page.waitForTimeout(900);
        const slug = thread.title
          .toLowerCase()
          .replace(/[^a-z0-9]+/gu, "-")
          .slice(0, 40);
        const name = `mock-${index.toString().padStart(2, "0")}-${slug}`;
        await page.screenshot({ path: path.join(directory, `${name}.${device}.png`) });
        // A subagent's own steps, in the pane its card opens: one settled, and one at work.
        for (const [suffix, cardTitle] of [
          ["pane", null],
          ["pane-working", "Trace the client"],
        ] as const) {
          const cards = page.locator(
            '[data-agent-key^="node:"] > .agent-step__row > button.agent-step__head',
          );
          const card = (cardTitle ? cards.filter({ hasText: cardTitle }) : cards).first();
          if (!slug.startsWith("subagents") || (await card.count()) === 0) continue;
          await card.click();
          await page.waitForTimeout(900);
          await page.screenshot({ path: path.join(directory, `${name}-${suffix}.${device}.png`) });
          await page.goBack();
          await page.waitForTimeout(400);
        }
      }
      await context.close();
    }
  }
} finally {
  await web.close();
}
process.stdout.write(`${JSON.stringify({ directory, pageErrors })}\n`);
