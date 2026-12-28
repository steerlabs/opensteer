import type { AnswerPlace } from "@opensteer/client/react";
import type { GestureResponderEvent } from "react-native";

export function answerEvents({ ref, begin, release, onScreen }: AnswerPlace) {
  const ended = ({ nativeEvent }: GestureResponderEvent) => {
    for (const { identifier } of nativeEvent.changedTouches) release(identifier);
  };
  return {
    ref,
    onTouchStart: ({ nativeEvent }: GestureResponderEvent) => {
      onScreen(nativeEvent.touches.map(({ identifier }) => identifier));
      for (const { identifier } of nativeEvent.changedTouches) begin(identifier);
    },
    onTouchCancel: ended,
    // A press is delivered on release. Keep that finger's starting time through the event.
    onTouchEnd: ended,
  };
}
