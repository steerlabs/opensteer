import type { HostedFrameHost, HostedPasskeysAdapter } from "@opensteer/client/host";
import type { HostedBrowserShortcut } from "@opensteer/protocol/hosted-browser";

const permissions = [
  "clipboard-read",
  "clipboard-write",
  "geolocation",
  "camera",
  "microphone",
  "fullscreen",
  "autoplay",
  "picture-in-picture",
];

/** The app's own chords, wherever the keyboard is: its page never receives them, as in a browser. */
export const appChords: ReadonlySet<string> = new Set([
  "k",
  "\\",
  "n",
  ",",
  ".",
  "arrowup",
  "arrowdown",
]);

/** The native menu must have exactly one chance to run each of its accelerators. */
export function frameShortcuts(desktop: boolean, mac: boolean): HostedBrowserShortcut[] {
  const keys: HostedBrowserShortcut[] = [];
  const command = mac ? "cmd" : "ctrl";
  const add = (key: string, mods: HostedBrowserShortcut["mods"], menu: boolean) => {
    keys.push({ key, mods, ...(menu ? { menu: true } : {}) });
  };
  for (const key of ["k", "\\"]) add(key, [command], desktop);
  for (const key of ["n", ",", "."]) add(key, [command], false);
  for (const key of ["ArrowUp", "ArrowDown"]) add(key, [command, "alt"], false);
  if (desktop) {
    add("F6", [], false);
    add("Escape", [], true);
    add("Tab", ["ctrl"], true);
    add("Tab", ["ctrl", "shift"], true);
    for (const key of ["l", "r", "[", "]", "f", "g", "s", "w", "t", ..."123456789"])
      add(key, [command], true);
    for (const key of ["c", "t", "g", "r", "[", "]"]) add(key, [command, "shift"], true);
    for (const key of ["ArrowLeft", "ArrowRight"]) add(key, [command, "alt"], true);
  } else add("f", [command], false);
  for (const key of ["=", "-", "0", "p"]) add(key, [command], false);
  return keys;
}

/** Give a new load a fresh WindowProxy. Never put a door address in src or in app history. */
export function webFrameHost(
  container: HTMLElement,
  options: {
    watch: boolean;
    desktop: boolean;
    setFrameOrigin?: ((id: string, origin: string | null) => Promise<void>) | undefined;
    setFrameScreenAwake?: ((id: string, on: boolean) => Promise<void>) | undefined;
    presence?: (() => Promise<boolean>) | undefined;
    passkeys?: HostedPasskeysAdapter | undefined;
  },
): HostedFrameHost {
  // Paint the panel during admission. A Watch shows its last still underneath.
  container.style.background = options.watch ? "" : "var(--surface-elevated)";
  const parent = location.origin;
  const permit = options.setFrameOrigin;
  const nativeScreen =
    options.desktop && permit && !options.watch ? options.setFrameScreenAwake : undefined;
  let current: HTMLIFrameElement | undefined;
  let port: MessagePort | undefined;
  let peer: MessagePort | undefined;
  let recovery: MessagePort | undefined;
  let listen: ((event: MessageEvent) => void) | undefined;
  let origin: string;
  let check: number | undefined;
  let monitor: ((visible: boolean) => void) | undefined;
  function clear() {
    monitor?.(false);
    monitor = undefined;
    if (listen) window.removeEventListener("message", listen);
    listen = undefined;
    port?.close();
    port = undefined;
    peer?.close();
    peer = undefined;
    recovery?.close();
    recovery = undefined;
    current?.remove();
    current = undefined;
  }
  return {
    parent,
    ...(permit
      ? {
          permit: async (origin: string) => {
            const id = crypto.randomUUID();
            await permit(id, origin);
            // The caller installs this permit only if the load still wins.
            // A pending replacement cannot change the live frame's lease.
            return {
              id,
              release() {
                void permit(id, null).catch(() => undefined);
              },
              ...(nativeScreen
                ? {
                    holdScreen() {
                      void nativeScreen(id, true).catch(() => undefined);
                      return () => {
                        void nativeScreen(id, false).catch(() => undefined);
                      };
                    },
                  }
                : {}),
            };
          },
        }
      : {}),
    ...(options.desktop && options.presence ? { presence: options.presence } : {}),
    ...(options.desktop && !options.watch && options.passkeys
      ? { passkeys: options.passkeys }
      : {}),
    keys: frameShortcuts(options.desktop, /Mac/.test(navigator.platform)),
    clear,
    load(address, receive, recovered, terminated) {
      clear();
      const target = new URL(address);
      origin = target.origin;
      target.searchParams.delete("appearance");
      const frame = document.createElement("iframe");
      current = frame;
      frame.title = options.watch ? "Live tab preview" : "Browser page";
      frame.referrerPolicy = "no-referrer";
      // location.replace leaves src unset. Delegate to the actual frame origin.
      if (!options.watch) {
        const features = nativeScreen ? permissions : [...permissions, "screen-wake-lock"];
        frame.allow = features.map((feature) => feature + " " + origin).join("; ");
      }
      frame.style.cssText = "width:100%;height:100%;border:0;display:block";
      if (!options.watch) {
        // Cross-origin WebKit children can see the device scheme instead of
        // the app's. Choose the initial shell before its first script runs.
        const scheme = getComputedStyle(container).colorScheme;
        if (scheme === "light" || scheme === "dark") target.searchParams.set("appearance", scheme);
        frame.style.colorScheme = "inherit";
        frame.style.background = "var(--surface-elevated)";
      }
      if (options.watch) {
        frame.tabIndex = -1;
        frame.style.pointerEvents = "none";
      }
      listen = (event) => {
        if (current !== frame || event.origin !== origin || event.source !== frame.contentWindow)
          return;
        const message: unknown = event.data;
        if (!message || typeof message !== "object" || !("t" in message)) return;
        if (message.t === "open") {
          recovery?.close();
          const reply = event.ports[0];
          recovery = reply;
          if (reply)
            reply.onmessage = ({ data }) => {
              if (current !== frame || recovery !== reply) return;
              if (data === "connected") recovered();
              else if (data === "session" || data === "ended" || data === "startup")
                receive({ t: "open", reason: data });
            };
          receive(message);
        } else if (!port && message.t === (options.watch ? "asleep" : "start_failed")) {
          receive(message);
        } else if (!port && message.t === "ready") {
          const wire = new MessageChannel();
          port = wire.port1;
          peer = wire.port2;
          // A lost renderer need not close its MessagePort. Ask the local
          // shell, never the cloud. Any traffic proves the document is alive.
          let missed = 0;
          if ("can" in message && Array.isArray(message.can) && message.can.includes("ping")) {
            monitor = (visible) => {
              window.clearInterval(check);
              missed = 0;
              if (!visible) return;
              check = window.setInterval(() => {
                if (current !== frame || port !== wire.port1) return;
                if (missed >= 3) {
                  window.clearInterval(check);
                  terminated();
                  return;
                }
                missed++;
                wire.port1.postMessage({ t: "ping" });
              }, 500);
            };
          }
          port.onmessage = ({ data }) => {
            if (current !== frame || port !== wire.port1) return;
            missed = 0;
            if (
              data?.t !== "pong" &&
              data?.t !== "ready" &&
              data?.t !== "asleep" &&
              data?.t !== "open"
            )
              receive(data);
          };
          receive(message);
          // connect is sent synchronously in response to a valid ready.
          if (peer) {
            wire.port1.close();
            wire.port2.close();
            port = undefined;
            peer = undefined;
          }
        }
      };
      window.addEventListener("message", listen);
      container.append(frame);
      frame.contentWindow!.location.replace(target.href);
    },
    post(command) {
      if (command.t === "connect") {
        if (peer && current) {
          current.contentWindow?.postMessage(command, origin, [peer]);
          monitor?.(command.visible);
        }
        peer = undefined;
      } else {
        if (command.t === "visibility") monitor?.(command.visible);
        // A second DOM transfer can blur a prompt inside the frame. The port
        // command still goes through so the viewer can choose its own field.
        if (command.t === "focus") {
          if (!current || !document.hasFocus()) return;
          if (document.activeElement !== current) current.focus({ preventScroll: true });
          if (document.activeElement !== current) return;
        }
        port?.postMessage(command);
      }
    },
  };
}
