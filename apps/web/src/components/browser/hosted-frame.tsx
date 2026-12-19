import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { HostedBrowser } from "@opensteer/client/host";
import { desktopBridge } from "../../desktop/desktop-bridge.js";
import { webFrameHost } from "./hosted-frame-host.js";

function editsPage(key: string) {
  return key.length === 1 || ["Backspace", "Delete", "Enter", "Dead", "Process"].includes(key);
}

export function Frame({
  browser,
  shown,
  tabId,
}: {
  browser: HostedBrowser;
  shown: boolean;
  tabId: string | undefined;
}) {
  const cover = useRef<HTMLDivElement>(null);
  const [waiting, setWaiting] = useState(!browser.frame.watch);
  const active = useSyncExternalStore(browser.subscribe, browser.inputTab, browser.inputTab);
  const mismatch = !browser.frame.watch && !!tabId && active !== browser.guest(tabId);
  const [held, setHeld] = useState(0);
  const [composing, setComposing] = useState(false);
  const [notice, setNotice] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  const refuse = () => {
    setNotice(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setNotice(false), 2400);
  };
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const desktop = desktopBridge();
    const element = root.current!;
    const host = webFrameHost(element, {
      setFrameOrigin: desktop?.browserPresentation?.setFrameOrigin,
      setFrameScreenAwake: desktop?.browserPresentation?.setFrameScreenAwake,
      desktop: !!desktop,
      watch: browser.frame.watch,
      presence: desktop?.browserPresentation?.personPresent,
    });
    const detach = browser.mount({
      ...host,
      frontTab: true,
      clear() {
        host.clear();
        setWaiting(!browser.frame.watch);
      },
    });
    const remove = browser.onEvent((message) => {
      if (message.t !== "key" || browser.frame.watch || !browser.frame.visible) return;
      if (
        (message.mods.includes("cmd") || message.mods.includes("ctrl")) &&
        message.key.toLowerCase() === "p"
      ) {
        browser.send({ t: "print" });
        return;
      }
      element.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: message.key,
          code: message.code,
          repeat: message.repeat,
          ctrlKey: message.mods.includes("ctrl"),
          metaKey: message.mods.includes("cmd"),
          shiftKey: message.mods.includes("shift"),
          altKey: message.mods.includes("alt"),
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    return () => {
      window.clearTimeout(timer.current);
      remove();
      detach();
    };
  }, [browser]);
  useLayoutEffect(() => {
    const container = root.current!;
    const update = () => {
      const visible =
        shown &&
        document.visibilityState === "visible" &&
        !container.parentElement?.closest("[hidden],[inert]");
      browser.visibility(visible, document.hasFocus(), tabId);
    };
    // Settings, drawers and thread switches can cover an otherwise mounted frame.
    const observer = new MutationObserver(update);
    for (
      let parent: HTMLElement | null = container.parentElement;
      parent;
      parent = parent.parentElement
    ) {
      observer.observe(parent, { attributes: true, attributeFilter: ["hidden", "inert"] });
    }
    update();
    const guest = browser.guest(tabId);
    if (shown && guest && !browser.frame.watch) browser.select(guest);
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      observer.disconnect();
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, [browser, shown, tabId]);
  // Keep the iframe rendering through admission. Only the shell can decide
  // where page input belongs after this frame names its first active tab.
  useLayoutEffect(() => {
    if (mismatch) setWaiting(true);
    if (!shown) {
      setHeld(0);
      setComposing(false);
    } else if (waiting && document.activeElement === document.body) {
      cover.current?.focus({ preventScroll: true });
    }
  }, [shown, waiting, mismatch]);
  useLayoutEffect(() => {
    if (!waiting || !shown || !active || !tabId || mismatch || held || composing) return;
    const wantsPage = document.activeElement === cover.current;
    root.current!.inert = false;
    setWaiting(false);
    if (wantsPage) browser.send({ t: "focus" });
  }, [active, browser, composing, held, mismatch, shown, tabId, waiting]);

  return (
    <>
      <div
        ref={root}
        data-live-page=""
        inert={waiting}
        style={{ position: "absolute", inset: 0 }}
      />
      {waiting && shown ? (
        <div
          ref={cover}
          className="browser-input-cover"
          data-live-page=""
          tabIndex={-1}
          style={{ position: "absolute", inset: 0, background: "var(--surface-elevated)" }}
          onPointerDown={(e) => e.currentTarget.focus({ preventScroll: true })}
          onKeyDown={(event) => {
            if (event.defaultPrevented) return;
            const shortcut = event.ctrlKey || event.metaKey;
            if (shortcut ? event.key.toLowerCase() !== "v" : !editsPage(event.key)) return;
            event.preventDefault();
            // Preserve no text or key codes. Wait out auto-repeat and composition.
            if (!event.repeat && !shortcut) setHeld((n) => n + 1);
            refuse();
          }}
          onKeyUp={(event) => {
            if (editsPage(event.key) && !event.ctrlKey && !event.metaKey)
              setHeld((n) => Math.max(0, n - 1));
          }}
          onCompositionStart={() => {
            setComposing(true);
            refuse();
          }}
          onCompositionEnd={() => setComposing(false)}
          onPaste={(e) => {
            e.preventDefault();
            refuse();
          }}
          onBlur={() => {
            setComposing(false);
            setHeld(0);
          }}
        />
      ) : null}
      {notice && shown ? (
        <div role="status" className="browser-input-notice">
          Page isn't ready. Type again when it appears.
        </div>
      ) : null}
    </>
  );
}
