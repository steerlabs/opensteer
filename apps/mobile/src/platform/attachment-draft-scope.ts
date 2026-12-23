// Kept apart from attachment-draft-files so plain modules can name a scope without loading Expo.
export interface AttachmentDraftScope {
  readonly deploymentId: string;
  readonly userId: string;
  readonly threadId: string;
}

/**
 * Local files for a first message, before the Thread it starts exists: one
 * new-task draft's. They belong to no Thread until the
 * Host has made the one they start.
 */
export type FirstMessageAttachmentDraftScope =
  | {
      readonly kind: "home-intro";
      readonly deploymentId: string;
      readonly userId: string;
    }
  | {
      readonly kind: "new-task";
      readonly deploymentId: string;
      readonly draftId: string;
      readonly userId: string;
    };

/**
 * Local files attached to the answer of one agent's question, or added to one waiting message
 * while it is edited. They are kept apart from the task's message draft, and only while this app
 * holds the answer or the edit open.
 */
export type HeldAttachmentDraftScope = {
  readonly deploymentId: string;
  readonly userId: string;
} & (
  | { readonly kind: "answer"; readonly requestId: string }
  | { readonly kind: "edit"; readonly messageId: string }
);

export type LocalAttachmentDraftScope =
  AttachmentDraftScope | FirstMessageAttachmentDraftScope | HeldAttachmentDraftScope;
