import { useEffect, useLayoutEffect, useState } from "react";
import type { HostClient } from "../host/client.js";

const pauseMs = 1_500;
const deadlines = new WeakMap<HostClient, Map<string, number>>();

type Agent = { readonly client: HostClient; readonly connectionId: string };

function agentKey({ client, connectionId }: Agent) {
  const { user, deploymentId } = client.getSnapshot();
  return JSON.stringify([deploymentId, user?.id, connectionId]);
}

function rememberStop(client: HostClient, key: string) {
  const held = deadlines.get(client) ?? new Map<string, number>();
  deadlines.set(client, held);
  const until = performance.now() + pauseMs;
  held.set(key, until);
  setTimeout(() => {
    if (held.get(key) === until) held.delete(key);
  }, pauseMs);
}

function remaining(client: HostClient, key: string) {
  const until = deadlines.get(client)?.get(key) ?? 0;
  return Math.max(0, Math.ceil(until - performance.now()));
}

/** On a touch screen the click of a tap can come this long after the finger is up. */
const tapClickMs = 300;

/**
 * When Resume replaces Stop, let a second tap land before enabling it: for a moment, and until
 * whatever was pressed meanwhile is up again. Opening an already stopped agent needs no delay,
 * and Stop must always be available at once.
 *
 * In a browser it hears the presses itself. The phone app passes `touched` from `useHeldTouch`.
 */
export function useResumeDelay(
  action: "stop" | "resume" | undefined,
  agent?: Agent,
  touched = false,
): boolean {
  const client = agent?.client;
  const key = agent && agentKey(agent);
  const [afterStop, setAfterStop] = useState(action === "stop");
  const [waited, setWaited] = useState(false);
  const [pressed, setPressed] = useState(false);

  // A replacement row can mount in the very same commit. React runs layout cleanups
  // before the new row's layout effect, so even that first paint respects the deadline.
  useLayoutEffect(() => {
    if (!client || !key) return;
    if (action === "stop") return () => rememberStop(client, key);
    setWaited(false);
    setAfterStop(remaining(client, key) > 0);
    return;
  }, [action, client, key]);

  useEffect(() => {
    if (action === "stop") {
      setAfterStop(true);
      setWaited(false);
      return;
    }
    if (!afterStop) return;
    const delay = client && key ? remaining(client, key) : pauseMs;
    const timer = setTimeout(() => setWaited(true), delay);
    return () => clearTimeout(timer);
  }, [action, afterStop, client, key]);
  useEffect(() => (afterStop ? watchPresses(setPressed) : undefined), [afterStop]);
  const holds = !waited || pressed || touched;
  useEffect(() => {
    if (action !== "stop" && !holds) setAfterStop(false);
  }, [action, holds]);
  return action === "resume" && afterStop && holds;
}

/** For the view around Stop and Resume in the phone app: whether a finger is down on it. */
export function useHeldTouch() {
  const [touched, setTouched] = useState(false);
  const [handlers] = useState(() => {
    // Count only fingers which began on the bar. Another view gets its own releases.
    type Touch = { readonly identifier: string | number };
    type Event = {
      readonly nativeEvent: {
        readonly changedTouches: readonly Touch[];
        readonly touches: readonly Touch[];
      };
    };
    const fingers = new Set<Touch["identifier"]>();
    const end = ({ nativeEvent }: Event) => {
      for (const finger of nativeEvent.changedTouches ?? []) fingers.delete(finger.identifier);
      if (!nativeEvent.touches?.length) fingers.clear();
      setTouched(fingers.size > 0);
    };
    return {
      onTouchStart: ({ nativeEvent }: Event) => {
        for (const finger of nativeEvent.changedTouches ?? nativeEvent.touches ?? [])
          fingers.add(finger.identifier);
        setTouched(true);
      },
      onTouchEnd: end,
      onTouchCancel: end,
    };
  });
  return [touched, handlers] as const;
}

// A replacement row inherits both the deadline and any press still in progress.
// Keep listening across the gap, even if the last row disappears before pointerup.
const listeners = new Set<(pressed: boolean) => void>();
const held = new Map<string, object>();
let ending: AbortController | undefined;

function stopIfIdle() {
  if (listeners.size || held.size) return;
  ending?.abort();
  ending = undefined;
}

function reportPresses() {
  for (const listener of listeners) listener(held.size > 0);
  stopIfIdle();
}

/** Tells whether a pointer, Enter or Space is down, from anywhere on the page. */
function watchPresses(report: (pressed: boolean) => void): (() => void) | undefined {
  if (typeof document === "undefined") return;
  listeners.add(report);
  report(held.size > 0);
  const leave = () => {
    listeners.delete(report);
    stopIfIdle();
  };
  if (ending) return leave;
  ending = new AbortController();
  const down = (name: string) => {
    held.set(name, {});
    reportPresses();
  };
  // The click a press ends in still comes after it, and must find Resume disabled.
  const up = (name: string, clickMs = 0) => {
    const press = held.get(name);
    if (!press) return;
    setTimeout(() => {
      if (held.get(name) !== press) return;
      held.delete(name);
      reportPresses();
    }, clickMs);
  };
  const pointerDown = (event: PointerEvent) => {
    // Another button opens a menu, and its end may never be told.
    if (event.button === 0 && !event.ctrlKey) down(`pointer ${event.pointerId}`);
  };
  const pointerUp = (event: PointerEvent) =>
    up(`pointer ${event.pointerId}`, event.pointerType === "touch" ? tapClickMs : 0);
  const pointerCancel = (event: PointerEvent) => up(`pointer ${event.pointerId}`);
  const keyDown = (event: KeyboardEvent) => {
    if (event.key === "Enter" || event.key === " ") down(event.key);
  };
  const keyUp = (event: KeyboardEvent) => {
    // A Mac does not tell of a key let go while Command is down.
    if (event.key === "Meta") ["Enter", " "].forEach((key) => up(key));
    else up(event.key);
  };
  // What is let go in another window is not told here.
  const away = () => {
    held.clear();
    reportPresses();
  };
  const options = { capture: true, signal: ending.signal };
  document.addEventListener("pointerdown", pointerDown, options);
  document.addEventListener("pointerup", pointerUp, options);
  document.addEventListener("pointercancel", pointerCancel, options);
  document.addEventListener("keydown", keyDown, options);
  document.addEventListener("keyup", keyUp, options);
  window.addEventListener("blur", away, { signal: ending.signal });
  return leave;
}
