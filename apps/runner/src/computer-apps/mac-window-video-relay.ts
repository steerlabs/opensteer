/**
 * The relay's original name. Window video is no longer Mac-only — a Windows or
 * Linux driver publishes its windows and displays on the same media uplink —
 * so the relay lives in `native-window-video-relay.ts` as
 * {@link NativeWindowVideoRelay}; this module keeps every existing import working.
 */
export * from "./native-window-video-relay.js";
export { NativeWindowVideoRelay as MacWindowVideoRelay } from "./native-window-video-relay.js";
