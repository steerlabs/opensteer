import { usageLimitNoticeText, type UsageLimitNotice } from "@opensteer/client/host";
import { useSyncExternalStore, type ReactNode } from "react";
import { useMobileClient } from "../ui/mobile-client-context.js";
import { ComposerNotice } from "./composer-notice.js";

/**
 * The account's usage limit can arrive after the composer. Keep it above the
 * controls so its buttons never take the place of the field or its actions.
 */
export function UsageNotice(props: {
  readonly notice: UsageLimitNotice | null;
  /** Where the AI is changed: the line itself opens it. */
  readonly onOpen: () => void;
}): ReactNode {
  return props.notice === null ? null : (
    <UsageNoticeLine notice={props.notice} onOpen={props.onOpen} />
  );
}

function UsageNoticeLine(props: {
  readonly notice: UsageLimitNotice;
  readonly onOpen: () => void;
}): ReactNode {
  const dismissals = useMobileClient().usageNotices;
  const dismissed = useSyncExternalStore(
    dismissals.subscribe,
    dismissals.getSnapshot,
    dismissals.getSnapshot,
  );
  if (dismissed === null || dismissed.has(props.notice.key)) return null;
  const text = usageLimitNoticeText(props.notice);
  return (
    <ComposerNotice
      onClose={() => dismissals.dismiss(props.notice.key)}
      open={{
        hint: "Opens AI settings",
        label: `${text}, ${props.notice.accountTitle}`,
        onPress: props.onOpen,
      }}
      tone="waiting"
    >
      {text}
    </ComposerNotice>
  );
}
