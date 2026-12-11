import type { ReactNode } from "react";
import { vi } from "vitest";

/**
 * The phone's file pickers and private copies, for tests that answer a
 * question: nothing is picked unless a test says what, and no file is touched.
 */
export const pickChatPhoto = vi.fn(async () => null);
export const pickChatFile = vi.fn(async () => null);
export const importPastedImage = vi.fn(async () => {
  throw new Error("No pasted image in this test.");
});
export const discardPastedImage = vi.fn();
export const openChatDraftFile = vi.fn(() => new Blob([]));
export const removeChatDraftFile = vi.fn();

/** The `+` menu as its trigger, with what it offers kept where a test can choose it. */
export const answerMenus = new Map<
  string,
  readonly { readonly id: string; readonly label: string; readonly onPress?: () => void }[]
>();
export const composerMenu = {
  NativeMenu: (props: {
    readonly accessibilityLabel: string;
    readonly children?: ReactNode;
    readonly options: readonly { readonly id: string; readonly label: string }[];
  }) => {
    answerMenus.set(props.accessibilityLabel, props.options);
    return props.children ?? null;
  },
};
export const removeAnswerDraftFiles = vi.fn();
