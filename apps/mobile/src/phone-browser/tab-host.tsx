import { useCallback, useEffect, useRef, useState } from "react";
import { randomUUID } from "expo-crypto";
import { useIsFocused } from "@react-navigation/native";
import type { ViewProps } from "react-native";
import Animated from "react-native-reanimated";
import { PhoneBrowserHost } from "../../modules/phone-browser/index.js";
import { useAppForeground } from "../ui/foreground.js";
import { usePageChrome } from "../browser/floating-page.js";
import type { PhoneBrowserManager, PhonePresentationAdmission } from "./manager.js";

const AnimatedHost = Animated.createAnimatedComponent(PhoneBrowserHost);

export function PhoneBrowserTabHost(
  props: ViewProps & {
    readonly manager: PhoneBrowserManager;
    readonly admission: PhonePresentationAdmission;
    readonly onError: (error: unknown) => void;
  },
) {
  const { manager, admission, onError, ...viewProps } = props;
  const [hostId] = useState(randomUUID);
  const focused = useIsFocused();
  const active = useAppForeground() && focused;
  // Once the native host is ready it never says so again for this mount: a replacement session
  // adopted under the same surface detaches the page, so the new admission is presented here.
  const readySurface = useRef<string | null>(null);
  const latest = useRef({ admission, onError });
  latest.current = { admission, onError };
  const ready = useCallback(() => {
    readySurface.current = admission.surfaceId;
    if (active) void manager.presentTab(admission, hostId).catch(onError);
  }, [active, manager, admission, hostId, onError]);
  const presented = useRef({
    active,
    sessionId: admission.sessionId,
    surfaceId: admission.surfaceId,
    bindingId: admission.bindingId,
  });
  useEffect(() => {
    const was = presented.current;
    presented.current = {
      active,
      sessionId: admission.sessionId,
      surfaceId: admission.surfaceId,
      bindingId: admission.bindingId,
    };
    // A new surface remounts the keyed native host, which says ready again on its own.
    // If that remounted host already fired onReady before this effect ran, preserve its readiness.
    if (was.surfaceId !== admission.surfaceId) {
      if (readySurface.current !== admission.surfaceId) readySurface.current = null;
      return;
    }
    if (!active || readySurface.current !== admission.surfaceId) return;
    // A popup may have borrowed the one visible slot while this route stayed mounted.
    // A normal app switch leaves it in place and needs no second native presentation.
    const resume = !was.active && !manager.getTabPresentation(admission.surfaceId)?.mount;
    if (!resume && was.sessionId === admission.sessionId && was.bindingId === admission.bindingId)
      return;
    const { admission: current, onError: report } = latest.current;
    void manager.presentTab(current, hostId).catch(report);
  }, [active, manager, hostId, admission.sessionId, admission.surfaceId, admission.bindingId]);
  useEffect(
    () => () => {
      readySurface.current = null;
    },
    [],
  );
  useEffect(
    () => () => {
      void manager.hideTab(admission.surfaceId, hostId).catch(latest.current.onError);
    },
    [manager, admission.surfaceId, hostId],
  );
  const chrome = usePageChrome();
  return (
    <AnimatedHost
      {...viewProps}
      barInsets={chrome?.barInsets ?? null}
      hostId={hostId}
      key={admission.surfaceId}
      onReady={ready}
      // A screen over this one takes the page's own swipes and pull until it is shown again.
      pageGestures={focused}
      pageScroll={chrome?.onPageScroll != null}
      {...(chrome?.onPageScroll ? { onPageScroll: chrome.onPageScroll } : {})}
    />
  );
}
