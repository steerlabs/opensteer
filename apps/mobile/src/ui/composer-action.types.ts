export interface ComposerActionProps {
  readonly busy: boolean;
  readonly disabled: boolean;
  /**
   * `next` points on, for a step that moves to the next question rather than sending;
   * `resume` plays, sending on what a Stop held.
   */
  readonly kind: "send" | "next" | "stop" | "resume";
  readonly label: string;
  readonly onPress: () => void;
}
