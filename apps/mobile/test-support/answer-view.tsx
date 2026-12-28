import type { ComponentProps } from "react";

/** Give the phone's answer rows a measurable ref and the touches that reached them. */
export function AnswerView(
  props: Pick<
    ComponentProps<"div">,
    "ref" | "children" | "onTouchStart" | "onTouchEnd" | "onTouchCancel"
  > & {
    accessibilityLabel?: string;
    testID?: string;
  },
) {
  return (
    <div
      aria-label={props.accessibilityLabel}
      data-testid={props.testID}
      onTouchCancel={props.onTouchCancel}
      onTouchEnd={props.onTouchEnd}
      onTouchStart={props.onTouchStart}
      ref={props.ref}
    >
      {props.children}
    </div>
  );
}
