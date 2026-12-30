import { observePageVisibility, pageVisible } from "../../page-visibility.js";
import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import type { HostedBrowser } from "@opensteer/client/host";
import { desktopBridge } from "../../desktop/desktop-bridge.js";
import { appChords, webFrameHost } from "./hosted-frame-host.js";
import { holdLetters, writes, type LetterHold } from "./letter-hold.js";

function unclaimed() {
  return (
    document.hasFocus() &&
    (!document.activeElement || document.activeElement === document.body) &&
    !document.querySelector('[aria-modal="true"]')
  );
}

// WebKit can keep routing keys into an inert, hidden frame even after blur().
// Give them back to the parent without adding a tab stop or choosing a field.
function releaseFrame(frame: HTMLIFrameElement) {
  frame.blur();
  if (document.activeElement !== frame) return;
  const body = document.body;
  const temporary = !body.hasAttribute("tabindex");
  if (temporary) body.tabIndex = -1;
  body.focus({ preventScroll: true });
  if (temporary) body.removeAttribute("tabindex");
}

const tabButtons = ".tab-strip__main, .tab-strip__all, .tab-strip__new, .side-tab__main";

// In a browser the pressed tab never has the keyboard, and the page being left gives it up. Here
// both can still hold it when the person chooses a page. Nothing else gives it up: no field, menu
// or dialog, and no tab reached by keyboard or screen reader.
function yieldKeyboard() {
  const active = document.activeElement;
  if (!document.hasFocus() || !(active instanceof HTMLElement)) return;
  if (active.closest("[data-live-page]")) {
    if (active instanceof HTMLIFrameElement) releaseFrame(active);
    else active.blur();
  } else if (active.matches(tabButtons) && !active.matches(":focus-visible")) active.blur();
}

/** Whether the page in `stage` has the keyboard, and the person did something there just now. */
export function actsInPage(stage: HTMLElement | null) {
  const active = document.activeElement;
  return (
    document.hasFocus() &&
    active instanceof HTMLIFrameElement &&
    !!stage?.contains(active) &&
    navigator.userActivation?.isActive === true
  );
}

/** The frame in `container`, while it is where the keyboard goes. */
function ownFrame(container: HTMLElement) {
  const frame = container.querySelector("iframe");
  return frame && document.activeElement === frame ? frame : null;
}

type CoverKey = Pick<KeyboardEvent, "code" | "key" | "location" | "shiftKey" | "altKey">;

// Use the physical key where possible. Otherwise keep the keypad distinct from the number row.
function coverKey({ code, key, location, shiftKey, altKey }: CoverKey) {
  const physical = !!code && code !== "Unidentified";
  return {
    id: physical ? code : `${location}:${key.toLowerCase()}`,
    printable: !physical && key.length === 1,
    location,
    shiftKey,
    altKey,
  };
}

type Press = ReturnType<typeof coverKey>;

function releaseKey(down: Map<string, Press>, up: Press) {
  if (down.delete(up.id) || !up.printable) return;
  // Shift or Alt can change the glyph between press and release, e.g. Shift+1 then 1.
  for (const press of down.values()) {
    if (
      press.printable &&
      press.location === up.location &&
      (press.shiftKey !== up.shiftKey || press.altKey !== up.altKey)
    ) {
      down.delete(press.id);
      return;
    }
  }
}

export function Frame({
  blank = false,
  browser,
  follow,
  focusDestination,
  shown,
  tabId,
  wasChosen,
}: {
  /** The address field takes the keyboard of a blank page. */
  blank?: boolean;
  browser: HostedBrowser;
  /** Called as the page opens a tab after something the person did in it: that tab's page is next. */
  follow?: RefObject<((tabId: string) => void) | null>;
  /** The strip's destination, even while a closed row is missing. Excludes tabs in use by agents. */
  focusDestination?: string | null;
  shown: boolean;
  tabId: string | undefined;
  wasChosen?: (tabId: string) => boolean;
}) {
  const cover = useRef<HTMLDivElement>(null);
  // Admission has its own input cover. Only a new choice can arm a retained page again.
  const offerKeyboard = useRef(true);
  const lastTab = useRef(tabId);
  const links = useRef<{ opener: string; child: string; returnKeyboard?: boolean }[]>([]);
  const keeper = useRef<HTMLDivElement>(null);
  const hold = useRef<LetterHold | null>(null);
  const report = useRef<() => void>(undefined);
  const [waiting, setWaiting] = useState(!browser.frame.watch);
  const active = useSyncExternalStore(browser.subscribe, browser.inputTab, browser.inputTab);
  const mismatch = !browser.frame.watch && !!tabId && active !== browser.guest(tabId);
  // Only keys still down on the cover. Never replay a press into the page.
  const down = useRef(new Map<string, Press>());
  const shortcuts = useRef(new Set<string>());
  const [held, setHeld] = useState(false);
  const [composing, setComposing] = useState(false);
  const releaseKeys = useCallback(() => {
    down.current.clear();
    shortcuts.current.clear();
    setHeld(false);
    setComposing(false);
  }, []);
  const [notice, setNotice] = useState<string | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const refuse = (words = "Page isn't ready. Type again when it appears.") => {
    setNotice(words);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setNotice(null), 2400);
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
      passkeys:
        !browser.frame.watch && desktop?.passkeys?.performHosted && desktop.passkeys.cancelHosted
          ? {
              available: desktop.passkeys.available,
              perform: desktop.passkeys.performHosted,
              cancel: desktop.passkeys.cancelHosted,
            }
          : undefined,
    });
    const detach = browser.mount({
      ...host,
      frontTab: true,
      clear() {
        host.clear();
        setWaiting(!browser.frame.watch);
        // After the connection has ended in full: a hold reports as it ends.
        const left = hold.current;
        if (left) queueMicrotask(left.end);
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
      // Pressed in the page, a chord of the app's own acts as anywhere else in the app.
      const own = appChords.has(message.key.toLowerCase());
      const target = own ? element.parentElement! : element;
      target.dispatchEvent(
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
    const onOnline = () => browser.frame.network(true);
    const onOffline = () => browser.frame.network(false);
    if (!browser.frame.watch) {
      window.addEventListener("online", onOnline);
      window.addEventListener("offline", onOffline);
    }
    return () => {
      if (!browser.frame.watch) {
        window.removeEventListener("online", onOnline);
        window.removeEventListener("offline", onOffline);
      }
      window.clearTimeout(timer.current);
      hold.current?.end();
      remove();
      detach();
    };
  }, [browser]);
  // The page has the focus from the first moment, and the letters after a pause.
  useLayoutEffect(() => {
    if (!follow) return;
    follow.current = (next) => {
      hold.current?.end();
      offerKeyboard.current = false;
      hold.current = holdLetters(keeper.current!, next, (how) => {
        if (how === "paused") browser.send({ t: "focus" });
        // The page has it now, or nobody.
        keeper.current?.blur();
        hold.current = null;
        report.current?.();
        if (how === "written") refuse("Click the page to type in it.");
      });
      keeper.current!.focus({ preventScroll: true });
      if (document.activeElement !== keeper.current) hold.current.end();
    };
    return () => {
      follow.current = null;
    };
  }, [browser, follow]);
  useLayoutEffect(() => {
    const container = root.current!;
    let pending: number | undefined;
    const hasKeyboard = () => document.hasFocus() && (!!hold.current || !!ownFrame(container));
    const update = () => {
      const covered = !!container.parentElement?.closest("[hidden],[inert]");
      if (covered) hold.current?.end();
      const visible = shown && pageVisible() && !covered;
      const frame = container.querySelector("iframe");
      browser.visibility(visible, hasKeyboard(), tabId);
      if (!visible && pageVisible() && frame && document.activeElement === frame)
        releaseFrame(frame);
    };
    // Making the inner page inert can move Chromium's focus back to its
    // hidden frame. Let that blur finish before returning the keys. Only
    // restore a control displaced in this turn, never an earlier owner.
    const onFocus = (event: FocusEvent) => {
      if (browser.frame.visible) return update();
      if (event.type !== "blur" || event.relatedTarget || pending !== undefined) return;
      const lost = event.target;
      pending = window.setTimeout(() => {
        const frame = container.querySelector("iframe");
        if (frame && document.activeElement === frame && pageVisible() && !browser.frame.visible) {
          if (lost instanceof HTMLElement && lost !== frame && lost.isConnected)
            lost.focus({ preventScroll: true });
          if (document.activeElement === frame) releaseFrame(frame);
        }
        pending = undefined;
      }, 0);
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
    observer.observe(container, { childList: true });
    const guest = browser.guest(tabId);
    const chosen = shown && !!tabId && wasChosen?.(tabId);
    const opener = lastTab.current;
    const moved = opener && tabId && opener !== tabId;
    if (moved && hold.current?.tabId === tabId) {
      const child = browser.getSnapshot().tabs.find((row) => row.id === guest);
      if (child && child.openerId === browser.guest(opener)) {
        if (links.current.at(-1)?.child !== opener) links.current = [];
        links.current.push({ opener, child: tabId });
      }
    }
    lastTab.current = tabId;
    report.current = update;
    if (!shown || !tabId || (moved && hold.current?.tabId !== tabId)) hold.current?.end();
    if (!shown) offerKeyboard.current = false;
    else if (chosen) {
      const waits = !!cover.current && document.activeElement === cover.current;
      const there = browser.inputTab() === guest && !!ownFrame(container);
      if (!waits && (blank || !there)) yieldKeyboard();
      offerKeyboard.current = !blank && (waits || unclaimed());
    } else if (moved && !hold.current) {
      // Not the person's choice: the keyboard stays with them.
      offerKeyboard.current = false;
      const frame = ownFrame(container);
      if (frame) releaseFrame(frame);
      else if (document.activeElement === cover.current) cover.current?.blur();
    }
    update();
    if (shown && guest && !browser.frame.watch) browser.select(guest);
    window.addEventListener("focus", onFocus, true);
    window.addEventListener("blur", onFocus, true);
    // Visibility must reach the shell first. Never hand input to a different page while switching.
    if (
      chosen &&
      offerKeyboard.current &&
      !container.inert &&
      guest &&
      browser.frame.visible &&
      !browser.frame.watch &&
      browser.inputTab() === guest &&
      unclaimed()
    ) {
      offerKeyboard.current = false;
      browser.send({ t: "focus" });
      update();
    }
    const stopVisibility = observePageVisibility(update);
    // While the page has the keyboard, only the frame hears the window go to the back or return.
    // Its word can come before this document knows, so look again until both agree.
    let agree: number | undefined;
    const stopFocus = browser.onEvent((message) => {
      // Only the first list missing the child decides. Another reply can arrive
      // before the hidden frame releases the keyboard, even after a manual close.
      if (message.t === "tabs") {
        const link = links.current.at(-1);
        if (link && link.child === tabId && browser.lacks(tabId)) {
          link.returnKeyboard ??=
            !message.requestId &&
            browser.frame.visible &&
            document.hasFocus() &&
            (!!ownFrame(container) || document.activeElement === keeper.current);
        }
      }
      if (message.t !== "focus") return;
      window.clearTimeout(agree);
      const look = (left: number) => {
        update();
        if (left > 0 && hasKeyboard() !== message.in) agree = window.setTimeout(look, 50, left - 1);
      };
      look(20);
    });
    return () => {
      stopFocus();
      window.clearTimeout(agree);
      window.clearTimeout(pending);
      observer.disconnect();
      window.removeEventListener("focus", onFocus, true);
      window.removeEventListener("blur", onFocus, true);
      stopVisibility();
    };
  }, [blank, browser, shown, tabId, wasChosen]);
  // The strip chooses a successor one render after the child disappears. Retrace
  // nested links only while that choice keeps taking us back to the exact opener.
  useLayoutEffect(() => {
    const link = links.current.at(-1);
    if (!link) return;
    if (!link.returnKeyboard) {
      if (!shown || tabId !== link.child || focusDestination !== tabId) links.current = [];
      return;
    }
    if (focusDestination === link.child) return;
    if (
      !shown ||
      tabId !== link.opener ||
      focusDestination !== tabId ||
      !follow?.current ||
      blank ||
      wasChosen?.(tabId) ||
      !browser.frame.visible ||
      !unclaimed()
    ) {
      links.current = [];
      return;
    }
    // A different tab may still be in front until select-tab takes effect.
    if (active !== browser.guest(tabId)) return;
    links.current.pop();
    follow.current(tabId);
    // If the opener becomes busy during the pause, end only this return hold.
    return hold.current?.end;
  }, [active, blank, browser, focusDestination, follow, shown, tabId, wasChosen]);
  // Keep the iframe rendering through admission. Only the shell can decide
  // where page input belongs after this frame names its first active tab.
  useLayoutEffect(() => {
    const other = hold.current && active && browser.guest(hold.current.tabId) !== active;
    if (other && (mismatch || !waiting)) hold.current?.end();
    if (mismatch) {
      setWaiting(true);
      // The browser goes to another tab: its page has the keyboard only if the person chose it.
      const frame = active && !hold.current ? ownFrame(root.current!) : null;
      if (frame) releaseFrame(frame);
    }
    if (!shown) {
      releaseKeys();
    } else if (waiting && offerKeyboard.current && unclaimed()) {
      cover.current?.focus({ preventScroll: true });
    }
    if (shown && !waiting && !mismatch && hold.current?.tabId === tabId) hold.current?.arrived();
  }, [active, browser, shown, tabId, waiting, mismatch, releaseKeys]);
  useLayoutEffect(() => {
    if (!waiting || !shown || !active || !tabId || mismatch || held || composing) return;
    shortcuts.current.clear();
    offerKeyboard.current = false;
    const wantsPage = document.activeElement === cover.current;
    root.current!.inert = false;
    setWaiting(false);
    if (wantsPage && !blank) browser.send({ t: "focus" });
    if (hold.current && hold.current.tabId !== tabId) {
      // The tab it was for has gone again, and the person is where they were.
      hold.current.tabId = tabId;
      hold.current.arrived(true);
    }
  }, [active, blank, browser, composing, held, mismatch, shown, tabId, waiting]);

  return (
    <>
      <div
        ref={root}
        data-live-page=""
        inert={waiting}
        style={{ position: "absolute", inset: 0 }}
      />
      {browser.frame.watch ? null : (
        <div
          ref={keeper}
          data-live-page="waiting"
          tabIndex={-1}
          style={{ position: "absolute", inset: 0, outline: "none", pointerEvents: "none" }}
        />
      )}
      {waiting && shown ? (
        <div
          ref={cover}
          className="browser-input-cover"
          data-live-page="waiting"
          tabIndex={-1}
          style={{ position: "absolute", inset: 0, background: "var(--surface-elevated)" }}
          onPointerDown={(e) => {
            if (!hold.current) e.currentTarget.focus({ preventScroll: true });
          }}
          // A press on the cover is the cover's alone.
          onMouseDown={(e) => e.preventDefault()}
          onKeyDown={(event) => {
            // A shortcut can outlast several letters. Its release belongs to the shortcut.
            if (!event.repeat && (event.ctrlKey || event.metaKey)) {
              const press = coverKey(event);
              if (press.printable) shortcuts.current.add(press.id);
            }
            if (event.defaultPrevented || !writes(event)) return;
            event.preventDefault();
            if (!event.repeat && !event.ctrlKey && !event.metaKey) {
              const press = coverKey(event);
              shortcuts.current.delete(press.id);
              down.current.set(press.id, press);
              setHeld(true);
            }
            refuse();
          }}
          onKeyUp={(event) => {
            const up = coverKey(event);
            if (shortcuts.current.delete(up.id)) return;
            releaseKey(down.current, up);
            if (!down.current.size) setHeld(false);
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
          onBlur={releaseKeys}
        />
      ) : null}
      {notice && shown ? (
        <div role="status" className="browser-input-notice">
          {notice}
        </div>
      ) : null}
    </>
  );
}
