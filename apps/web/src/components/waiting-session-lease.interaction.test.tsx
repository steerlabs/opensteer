// @vitest-environment happy-dom

import { mockInputQueue } from "@opensteer/client/mock";
import { controlledClientSession } from "@opensteer/client/test-support";
import {
  createId,
  ModelSelectionSchema,
  type ContentPart,
  type ThreadInputQueue,
} from "@opensteer/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  waitingInputs,
  type HostClient,
  type WaitingInput,
  type WaitingMessageEditor,
} from "@opensteer/client/host";
import { WaitingInputs } from "./waiting-inputs.js";
import { textareaView } from "./composer-editor.test-support.js";
import { loadTheRest } from "./later.js";

beforeAll(loadTheRest);
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | null = null;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

type Item = ThreadInputQueue["items"][number];

function item(
  id: string,
  text: string,
  flags: Partial<Pick<Item, "canCancel" | "canEdit" | "canMove" | "canSteer" | "lease">> = {},
): Item {
  return {
    canCancel: false,
    canEdit: false,
    canMove: false,
    canSteer: false,
    lease: null,
    ...flags,
    input: { policy: "queue", state: "pending" },
    message: {
      author: { displayName: "Me", kind: "human", userId: "me" },
      content: [{ text, type: "text" }],
      createdAt: "2026-10-31T12:00:00.000Z",
      id,
      kind: "input",
      runId: null,
      sequence: "1",
    },
  } as unknown as Item;
}

function inputsOf(items: Item[], ownsSessionLease: boolean): WaitingInput[] {
  return waitingInputs(
    mockInputQueue(
      {
        items,
        paused: false,
        steerRunId: null,
        threadId: "thread",
      } as unknown as ThreadInputQueue,
      "0",
      () => ownsSessionLease,
    ),
  );
}

function fakeEditor(body: string): WaitingMessageEditor {
  return {
    releaseLease: vi.fn(async () => undefined),
    cancel: vi.fn(async () => undefined),
    content: [{ text: body, type: "text" }],
    leaseId: "local-lease",
    read: vi.fn(async (): Promise<readonly ContentPart[]> => [{ text: body, type: "text" }]),
    revision: 0,
    save: vi.fn(async () => ({ editedAt: "2026-10-31T12:01:00.000Z", revision: 1 })),
    touch: vi.fn(),
  };
}

const task = {
  accessMode: "full-access" as const,
  environmentId: "env",
  harnessInstanceId: createId("harnessInstance"),
  modelSelection: ModelSelectionSchema.parse({
    modelId: "gpt-6",
    options: {},
    providerId: "openai",
  }),
};

function render(client: HostClient, inputs: WaitingInput[]) {
  const host = client.connection
    ? client
    : ({
        ...client,
        getSnapshot: () => ({ deploymentId: null }),
        connection: controlledClientSession().connection,
      } as unknown as HostClient);
  return (
    <MemoryRouter>
      <WaitingInputs
        client={host}
        disabled={false}
        inputs={inputs}
        onError={vi.fn()}
        paused={false}
        placements={[]}
        resumable={false}
        thread={task}
        viewerUserId="me"
      />
    </MemoryRouter>
  );
}

function mount(element: React.ReactElement): HTMLDivElement {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => root?.render(element));
  return container;
}

function buttons(container: HTMLElement): string[] {
  return [...container.querySelectorAll("button")].map(
    (button) => button.getAttribute("aria-label") ?? button.textContent ?? "",
  );
}

async function clickWords(container: HTMLElement, messageId: string) {
  const words = container.querySelector(`[data-message-id="${messageId}"] .message-fold`);
  if (!words) throw new Error(`No words for ${messageId}`);
  await act(async () => (words as HTMLElement).click());
}

const field = (container: HTMLElement) => {
  const element = container.querySelector<HTMLElement>(".composer-editor__field");
  return element ? textareaView(element) : null;
};

describe("same-session waiting message edit lease in another window or after reload", () => {
  it("shows a same-session edit lease from another tab or prior reload as held elsewhere with Release", async () => {
    const lease = {
      deviceLabel: "Chrome on macOS",
      expiresAt: "2026-10-31T12:02:00.000Z",
      leaseId: "other-tab-lease",
    };
    const editWaitingMessage = vi.fn();
    const releaseWaitingMessage = vi.fn(async () => undefined);
    const client = { editWaitingMessage, releaseWaitingMessage } as unknown as HostClient;

    const container = mount(
      render(
        client,
        inputsOf(
          [
            item("mine", "Check the Q4 report", {
              canCancel: true,
              canEdit: true,
              canSteer: true,
              lease,
            }),
          ],
          true,
        ),
      ),
    );

    expect(container.textContent).toContain("Being edited in another window");
    expect(buttons(container)).not.toContain("Edit this message");
    expect(buttons(container)).toContain("Release");

    await clickWords(container, "mine");
    expect(editWaitingMessage).not.toHaveBeenCalled();

    const releaseButton = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (candidate) => candidate.textContent === "Release",
    );
    expect(releaseButton).toBeDefined();
    await act(async () => releaseButton!.click());
    expect(releaseWaitingMessage).toHaveBeenCalledWith("thread", "mine");
  });

  it("keeps an edit opened in this tab active when the Host reports the session lease", async () => {
    const lease = {
      deviceLabel: "Chrome on macOS",
      expiresAt: "2026-10-31T12:02:00.000Z",
      leaseId: "local-lease",
    };
    const editor = fakeEditor("Check the Q4 report");
    const editWaitingMessage = vi.fn(async () => editor);
    const client = { editWaitingMessage } as unknown as HostClient;

    const container = mount(
      render(client, inputsOf([item("mine", "Check the Q4 report", { canEdit: true })], false)),
    );
    await clickWords(container, "mine");
    expect(field(container)?.value).toBe("Check the Q4 report");

    act(() =>
      root?.render(
        render(
          client,
          inputsOf([item("mine", "Check the Q4 report", { canEdit: true, lease })], true),
        ),
      ),
    );
    expect(field(container)?.value).toBe("Check the Q4 report");
    expect(container.textContent).not.toContain("Being edited in another window");
  });

  it("avoids flicker while this tab releases its own lease and still flags a later edit in another window", async () => {
    const lease = {
      deviceLabel: "Chrome on macOS",
      expiresAt: "2026-10-31T12:02:00.000Z",
      leaseId: "local-lease",
    };
    const editor = fakeEditor("Check the Q4 report");
    const client = {
      editWaitingMessage: vi.fn(async () => editor),
      releaseWaitingMessage: vi.fn(async () => undefined),
    } as unknown as HostClient;

    const container = mount(
      render(client, inputsOf([item("mine", "Check the Q4 report", { canEdit: true })], false)),
    );
    await clickWords(container, "mine");
    act(() =>
      root?.render(
        render(
          client,
          inputsOf([item("mine", "Check the Q4 report", { canEdit: true, lease })], true),
        ),
      ),
    );

    const cancelButton = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (candidate) => candidate.textContent === "Cancel",
    );
    expect(cancelButton).toBeDefined();
    await act(async () => cancelButton!.click());
    expect(field(container)).toBeNull();
    expect(container.textContent).not.toContain("Being edited in another window");

    // Once the Host clears the old lease, a later lease from another window is flagged.
    act(() =>
      root?.render(
        render(client, inputsOf([item("mine", "Check the Q4 report", { canEdit: true })], false)),
      ),
    );
    act(() =>
      root?.render(
        render(
          client,
          inputsOf([item("mine", "Check the Q4 report", { canEdit: true, lease })], true),
        ),
      ),
    );
    expect(container.textContent).toContain("Being edited in another window");
    expect(buttons(container)).toContain("Release");
  });
});
