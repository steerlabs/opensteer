import type { ReactNode } from "react";
import { vi } from "vitest";
import type {
  AttachmentSource,
  PickedAttachmentSource,
} from "../src/platform/attachment-draft-files.js";

/**
 * The phone's file pickers and private copies, for tests that write a message or answer a
 * question: nothing is chosen unless a test says what, and no file is touched.
 */
export class AttachmentProblem extends Error {}
export const choosePhotos = vi.fn(
  async (_room: number): Promise<readonly AttachmentSource[]> => [],
);
export const chooseFiles = vi.fn(async (): Promise<readonly AttachmentSource[]> => []);
/** A copy named after its source. */
export const importAttachment = vi.fn(
  async (_scope: unknown, source: AttachmentSource): Promise<PickedAttachmentSource> => ({
    file: {} as never,
    localUri: `${source.uri}.draft`,
    mediaType: source.mediaType,
    name: source.name,
    sizeBytes: 1_024,
  }),
);
export const discardAttachmentSource = vi.fn((_source: AttachmentSource) => undefined);
export const openChatDraftFile = vi.fn(() => new Blob([]));
export const removeChatDraftFile = vi.fn();

export function chosenFile(name: string, mediaType = "image/jpeg"): AttachmentSource {
  return { mediaType, name, temporary: true, uri: `file:///chosen/${name}` };
}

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
