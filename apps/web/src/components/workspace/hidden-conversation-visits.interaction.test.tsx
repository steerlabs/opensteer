// @vitest-environment happy-dom
import { createId, type NotificationView } from "@opensteer/core";
import { taskList } from "@opensteer/client/host";
import type { MockHostClient } from "@opensteer/client/mock";
import { act } from "react";
import { expect, it, vi, type MockInstance } from "vitest";
import {
  client,
  click,
  element,
  goTo,
  mount,
  pageTab,
  settle,
  tabSearch,
  until,
} from "./workspace.interaction.test-support.js";

vi.mock("../../ui-utils.js", async (original) => ({
  ...(await original<typeof import("../../ui-utils.js")>()),
  useWindowInForeground: () => true,
  windowInForeground: () => true,
}));
vi.mock("../../desktop/notifications.js", async (original) => ({
  ...(await original<typeof import("../../desktop/notifications.js")>()),
  toldInWindow: vi.fn(),
  showNotification: async () => "shown" as const,
}));

const popUps = () =>
  [...document.querySelectorAll<HTMLElement>(".pop-up")].map((card) => card.textContent ?? "");

async function openConversation(options: { readonly withPlace: boolean; readonly width?: number }) {
  const listeners = new Set<(notification: NotificationView) => void>();
  let threadId = "";
  let title = "";
  let incomingReportAt: string | null = null;
  let last: ReturnType<MockHostClient["getSnapshot"]> | null = null;
  let shown: ReturnType<MockHostClient["getSnapshot"]> | null = null;
  let visitSpy!: MockInstance<MockHostClient["visitThread"]>;

  await mount(
    (source) => {
      const open = taskList(source.getSnapshot()).open;
      const row = open.find(({ tone }) => tone === "idle") ?? open[0]!;
      threadId = row.threadId;
      title = row.title;
      return options.withPlace
        ? `/tasks/${threadId}${tabSearch(pageTab(source))}`
        : `/tasks/${threadId}`;
    },
    {
      ...(options.width !== undefined ? { width: options.width } : {}),
      hostClient: (source: MockHostClient) => {
        const read = source.getSnapshot.bind(source);
        vi.spyOn(source, "getSnapshot").mockImplementation(() => {
          const next = read();
          if (next !== last || !shown) {
            last = next;
            shown =
              incomingReportAt === null
                ? next
                : {
                    ...next,
                    threads: next.threads.map((thread) =>
                      thread.id === threadId
                        ? { ...thread, latestRunCompletedAt: incomingReportAt }
                        : thread,
                    ),
                  };
          }
          return shown;
        });
        vi.spyOn(source, "subscribeNotifications").mockImplementation((listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        });
        visitSpy = vi.spyOn(source, "visitThread");
        return source;
      },
    },
  );
  await settle(50);
  visitSpy.mockClear();

  const deliverReport = async (at: string, body: string) => {
    incomingReportAt = at;
    last = null;
    await act(async () => {
      const envId = client.getSnapshot().environments[0]!.id;
      client.setEnvironmentConnected(envId, true);
      for (const listener of listeners) {
        listener({
          id: createId("notification"),
          kind: "reply-published",
          title,
          body,
          messageId: createId("message"),
          occurredAt: at,
          requestId: null,
          runId: createId("run"),
          threadId,
        } as NotificationView);
      }
    });
    await settle(50);
  };

  return { deliverReport, threadId, visitSpy };
}

it("marks an incoming report read at once when the conversation is visible", async () => {
  const { deliverReport, threadId, visitSpy } = await openConversation({ withPlace: false });

  const reportAt = "2099-01-01T08:00:00.000Z";
  await deliverReport(reportAt, "Visible report");

  await until("The visible conversation never marked the report read", () => {
    expect(visitSpy).toHaveBeenCalledWith(threadId, reportAt);
  });
  expect(popUps()).toEqual([]);
});

it("keeps an incoming report unread and its pop-up open while the conversation dock is closed", async () => {
  const { deliverReport, threadId, visitSpy } = await openConversation({ withPlace: true });
  await click(element<HTMLButtonElement>('button[aria-label="Hide the conversation"]'));
  await until("The conversation dock never closed", () => {
    expect(document.querySelector(".workspace--dock-closed")).not.toBeNull();
  });

  const reportAt = "2099-01-01T08:00:00.000Z";
  await deliverReport(reportAt, "Weekday report: all clear");

  expect(visitSpy).not.toHaveBeenCalled();
  expect(popUps().join("\n")).toContain("Weekday report: all clear");

  await click(element<HTMLButtonElement>('button[aria-label="Show the conversation"]'));
  await until("Opening the conversation never marked the report read", () => {
    expect(visitSpy).toHaveBeenCalledWith(threadId, reportAt);
  });
});

it("keeps an incoming report unread and shows its pop-up while Settings covers the conversation", async () => {
  const { deliverReport, threadId, visitSpy } = await openConversation({ withPlace: false });
  await act(async () => void goTo!("/settings/general"));
  await act(async () => vi.dynamicImportSettled());
  await settle(50);

  const reportAt = "2099-01-01T08:00:00.000Z";
  await deliverReport(reportAt, "Weekday report: all clear");

  expect(visitSpy).not.toHaveBeenCalled();
  expect(popUps().join("\n")).toContain("Weekday report: all clear");

  await click(element<HTMLElement>(".pop-up .pop-up__action"));
  await until("Returning from Settings never marked the report read", () => {
    expect(visitSpy).toHaveBeenCalledWith(threadId, reportAt);
  });
});

it("keeps an incoming report unread while the narrow phone sheet is folded under a place", async () => {
  const { deliverReport, threadId, visitSpy } = await openConversation({
    withPlace: true,
    width: 390,
  });
  expect(document.querySelector(".thread--sheet-closed")).not.toBeNull();

  const reportAt = "2099-01-01T08:00:00.000Z";
  await deliverReport(reportAt, "Weekday report: all clear");

  expect(visitSpy).not.toHaveBeenCalled();

  await click(element<HTMLButtonElement>(".thread .thread__sheet-handle"));
  await until("Opening the sheet never marked the report read", () => {
    expect(visitSpy).toHaveBeenCalledWith(threadId, reportAt);
  });
});

it("keeps an incoming report unread while a subagent is open over the conversation", async () => {
  const { deliverReport, threadId, visitSpy } = await openConversation({ withPlace: true });
  await act(
    async () =>
      void goTo!(`/tasks/${threadId}${tabSearch(pageTab())}&subagent=${createId("executionNode")}`),
  );
  await until("The subagent pane never opened over the conversation", () => {
    expect(document.querySelector(".thread--pushed")).not.toBeNull();
    expect(document.querySelector(".subagent-pane__back")).not.toBeNull();
  });

  const reportAt = "2099-01-01T08:00:00.000Z";
  await deliverReport(reportAt, "Weekday report: all clear");

  expect(visitSpy).not.toHaveBeenCalled();

  await click(element<HTMLButtonElement>(".subagent-pane__back"));
  await until("Returning from the subagent never marked the report read", () => {
    expect(visitSpy).toHaveBeenCalledWith(threadId, reportAt);
  });
});
