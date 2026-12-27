import type { HostClient } from "./client.js";
import { mutationIdempotencyKey } from "./rpc-result.js";

const indefinite = { label: "Indefinitely", until: "9999-12-31T23:59:59.000Z" };

export function reminderTime(until: string): string {
  return until === indefinite.until
    ? indefinite.label
    : new Date(until).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

// Calendar choices use the clock and time zone of the device showing the menu.
export function reminderChoices(now: Date) {
  const calendar = (days: number, hour: number) =>
    new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, hour);
  const monday = (8 - now.getDay()) % 7 || 7;
  const seen = new Set<number>();
  return [
    { label: "In 1 hour", at: new Date(now.getTime() + 3600000) },
    { label: "In 3 hours", at: new Date(now.getTime() + 10800000) },
    { label: "This evening", at: calendar(0, 18) },
    { label: "Tomorrow", at: calendar(1, 9) },
    { label: monday === 1 ? "Tomorrow" : "Next week", at: calendar(monday, 9) },
  ]
    .sort((a, b) => Math.floor(a.at.getTime() / 60000) - Math.floor(b.at.getTime() / 60000))
    .flatMap(({ label, at }) => {
      const minute = Math.floor(at.getTime() / 60000);
      if (at <= now || seen.has(minute)) return [];
      seen.add(minute);
      return [
        {
          label:
            label +
            " · " +
            at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }),
          until: at.toISOString(),
        },
      ];
    })
    .concat(indefinite);
}

export function markTaskUnread(client: HostClient, threadId: string) {
  return client.dispatch({
    type: "thread.markUnread",
    threadId,
    idempotencyKey: mutationIdempotencyKey("mark-unread"),
  });
}

export function remindTask(client: HostClient, threadId: string, until: string | null) {
  return client.dispatch({
    type: "thread.reminder",
    threadId,
    until,
    idempotencyKey: mutationIdempotencyKey("reminder"),
  });
}
