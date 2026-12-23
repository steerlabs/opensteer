import { useSyncExternalStore, type RefObject } from "react";
import { z } from "zod";
import {
  createUsageNoticeDismissals,
  usageLimitNotice,
  usageLimitNoticeText,
  type UsageLimitNotice,
  type UsageLimitNoticeInput,
  type UsageNoticeDismissals,
} from "@opensteer/client/host";
import { useShell } from "./app-shell.js";
import { ComposerNotice, type ComposerNoticeProps } from "./composer-notices.js";

const DismissedSchema = z.array(z.string().max(512)).max(64);

const dismissals = new Map<string, UsageNoticeDismissals>();

/** This browser profile's dismissals kept under one key, shared by everything on screen. */
export function browserNoticeDismissals(
  storageKey: "opensteer.usage-notices.dismissed",
): UsageNoticeDismissals {
  let store = dismissals.get(storageKey);
  if (!store) {
    store = createUsageNoticeDismissals({
      read: () => {
        const parsed = DismissedSchema.safeParse(
          JSON.parse(localStorage.getItem(storageKey) ?? "[]"),
        );
        return parsed.success ? parsed.data : [];
      },
      write: (keys) => localStorage.setItem(storageKey, JSON.stringify(keys)),
    });
    dismissals.set(storageKey, store);
  }
  return store;
}

/**
 * An AI account that has run out of plan capacity, above the message box it would answer from.
 * Closing it changes nothing but whether it is shown.
 */
export function UsageNotice({
  action,
  entries,
  placements,
  returnFocusTo,
  selection,
}: {
  /** A way forward the owner can offer, such as switching account in place. */
  readonly action?: ComposerNoticeProps["action"];
  readonly entries?: UsageLimitNoticeInput["entries"];
  readonly placements: UsageLimitNoticeInput["placements"];
  /** Where the keyboard goes once it is closed: the words being written. */
  readonly returnFocusTo: RefObject<HTMLElement | null>;
  readonly selection: UsageLimitNoticeInput["selection"];
}) {
  const { snapshot } = useShell();
  const deploymentId = snapshot.deploymentId;
  const userId = snapshot.user?.id;
  const notice =
    deploymentId && userId
      ? usageLimitNotice({
          ...(entries ? { entries } : {}),
          placements,
          scope: { deploymentId, userId },
          selection,
        })
      : null;
  return <UsageNoticeLine notice={notice} action={action} returnFocusTo={returnFocusTo} />;
}

export function UsageNoticeLine({
  notice,
  action,
  returnFocusTo,
}: {
  readonly notice: UsageLimitNotice | null;
  readonly action?: ComposerNoticeProps["action"];
  readonly returnFocusTo: RefObject<HTMLElement | null>;
}) {
  const store = browserNoticeDismissals("opensteer.usage-notices.dismissed");
  const dismissed = useSyncExternalStore(store.subscribe, store.getSnapshot);
  if (notice === null || dismissed === null || dismissed.has(notice.key)) return null;
  return (
    <ComposerNotice
      about="usage"
      action={action}
      onClose={() => {
        returnFocusTo.current?.focus();
        store.dismiss(notice.key);
      }}
      title={<span title={notice.accountTitle}>{usageLimitNoticeText(notice)}</span>}
      tone="waiting"
    />
  );
}
