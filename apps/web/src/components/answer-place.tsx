import { useAnswerDelay, type AnswerPlace } from "@opensteer/client/react";
import type { RequestView, ReviewedRequest } from "@opensteer/client/host";
import type { RequestResponse } from "@opensteer/core";
import { useRef, type KeyboardEvent, type MouseEvent, type PointerEvent } from "react";
import { useWindowInForeground } from "../ui-utils.js";

export interface ReviewedAnswer {
  readonly reviewed: ReviewedRequest;
  readonly response: RequestResponse;
}

export function useWebAnswer(request: RequestView, detail?: string) {
  const delay = useAnswerDelay(request, useWindowInForeground(), detail);
  return { ...delay, bind: useAnswerEvents(delay) };
}

export function useAnswerEvents({ ref, begin, end }: AnswerPlace) {
  const released = useRef<{ id: number; touch: boolean; row: EventTarget } | null>(null);
  return {
    ref,
    onPointerDownCapture: (event: PointerEvent) => {
      released.current = null;
      begin(`pointer:${event.pointerId}`);
    },
    onPointerCancelCapture: (event: PointerEvent) => end(`pointer:${event.pointerId}`),
    onPointerUpCapture: (event: PointerEvent) => {
      released.current = {
        id: event.pointerId,
        touch: event.pointerType === "touch",
        row: event.currentTarget,
      };
    },
    onClickCapture: (event: MouseEvent) => {
      const click = event.nativeEvent;
      const up = released.current;
      released.current = null;
      // WebKit can follow a touch release with a mouse click carrying the mouse's ID.
      // Check the original touch's start time, as for a click without a pointer ID.
      const fromTouch =
        up?.touch &&
        up.row === event.currentTarget &&
        "pointerType" in click &&
        click.pointerType === "mouse";
      const id = "pointerId" in click && !fromTouch ? Number(click.pointerId) : (up?.id ?? null);
      const accepted = id === null ? undefined : end(`pointer:${id}`);
      // Keyboard and assistive clicks can arrive without a pointer press.
      if (accepted === false || (accepted === undefined && click.detail > 0)) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    onKeyDownCapture: (event: KeyboardEvent) => {
      const button = event.target instanceof HTMLButtonElement;
      const space = button && event.key === " ";
      if (space) begin("Space", event.repeat);
      if (event.repeat && button && (space || event.key === "Enter")) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    onKeyUpCapture: (event: KeyboardEvent) => {
      if (event.key !== " " || end("Space") || !(event.target instanceof HTMLButtonElement)) return;
      event.preventDefault();
      event.stopPropagation();
    },
  };
}
