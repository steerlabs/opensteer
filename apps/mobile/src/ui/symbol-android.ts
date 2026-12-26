import type { AndroidSymbol } from "expo-symbols";
import type { NativeMenuIcon } from "../thread/composer-menu.js";
import type { SFSymbolName } from "./symbol.js";

/**
 * Every SF Symbol the app names, as the Material Symbol Android draws for the
 * same meaning.
 *
 * `expo-symbols` renders these from the bundled `MaterialSymbols_400Regular`
 * font, so an Android row gets a real system glyph — sized, centred and hinted
 * like every other icon on the platform — instead of a Unicode stand-in that
 * the device font may draw as a box, an emoji, or at an odd baseline. The
 * record is total over `SFSymbolName`: adding a name to the union without a
 * Material counterpart here fails the typecheck, and a value that is not a
 * real Material Symbol fails it too (`AndroidSymbol` is the font's own list).
 */
export const androidMaterialSymbol: Readonly<Record<SFSymbolName, AndroidSymbol>> = {
  "123.rectangle": "pin",
  archivebox: "inventory_2",
  "arrow.clockwise": "refresh",
  "arrow.down": "arrow_downward",
  "arrow.down.circle": "arrow_circle_down",
  "arrow.down.backward.circle": "south_west",
  "arrow.left": "arrow_back",
  "arrow.right": "arrow_forward",
  "arrow.triangle.2.circlepath.camera": "cameraswitch",
  "arrow.triangle.branch": "call_split",
  "arrow.turn.down.right": "subdirectory_arrow_right",
  "arrow.up": "arrow_upward",
  "arrow.up.right": "north_east",
  "arrow.up.arrow.down": "swap_vert",
  "arrow.up.left.and.arrow.down.right": "open_in_full",
  "arrowshape.turn.up.left": "reply",
  asterisk: "asterisk",
  at: "alternate_email",
  bell: "notifications",
  bolt: "bolt",
  "bubble.left": "chat_bubble",
  "bubble.left.fill": "chat_bubble",
  "bubble.left.and.bubble.right": "forum",
  calendar: "calendar_today",
  camera: "photo_camera",
  checklist: "checklist",
  circle: "circle",
  checkmark: "check",
  "checkmark.circle": "check_circle",
  "checkmark.circle.fill": "check_circle",
  "checkmark.square.fill": "check_box",
  "chevron.down": "expand_more",
  "chevron.left": "chevron_left",
  "chevron.right": "chevron_right",
  "chevron.up": "expand_less",
  // Drawn beside work that is still running.
  "circle.dotted": "progress_activity",
  clock: "schedule",
  "clock.arrow.circlepath": "history",
  cloud: "cloud",
  cpu: "memory",
  desktopcomputer: "desktop_mac",
  doc: "draft",
  "doc.text": "description",
  ellipsis: "more_horiz",
  "exclamationmark.circle": "error",
  "exclamationmark.triangle.fill": "warning",
  eye: "visibility",
  folder: "folder",
  gearshape: "settings",
  globe: "language",
  "hand.raised": "back_hand",
  hifispeaker: "speaker",
  "icloud.slash": "cloud_off",
  house: "home",
  "house.fill": "home",
  key: "key",
  keyboard: "keyboard",
  laptopcomputer: "laptop_mac",
  "laptopcomputer.and.iphone": "devices",
  lightbulb: "lightbulb",
  "line.3.horizontal": "menu",
  "line.3.horizontal.decrease": "filter_list",
  link: "link",
  "list.bullet": "format_list_bulleted",
  "location.fill": "near_me",
  lock: "lock",
  "lock.open": "lock_open",
  mic: "mic",
  "mic.slash": "mic_off",
  moon: "dark_mode",
  number: "tag",
  paperclip: "attach_file",
  macmini: "host",
  magnifyingglass: "search",
  pause: "pause",
  pencil: "edit",
  person: "person",
  "person.2": "group",
  "person.3": "groups",
  "person.badge.plus": "person_add",
  "person.crop.circle": "account_circle",
  "person.crop.circle.badge.exclamationmark": "person_alert",
  photo: "image",
  pin: "push_pin",
  "pin.slash": "keep_off",
  play: "play_arrow",
  plus: "add",
  power: "power_settings_new",
  powerplug: "power",
  "puzzlepiece.extension": "extension",
  "qrcode.viewfinder": "qr_code_scanner",
  "questionmark.circle": "help",
  // A tab or window of the browser.
  "rectangle.on.rectangle": "tab",
  "rectangle.portrait.and.arrow.right": "logout",
  repeat: "repeat",
  safari: "explore",
  "server.rack": "dns",
  shield: "shield",
  "sidebar.left": "left_panel_open",
  smartphone: "smartphone",
  sparkles: "auto_awesome",
  square: "check_box_outline_blank",
  "square.grid.2x2": "grid_view",
  "square.on.square": "content_copy",
  "square.fill.on.square.fill": "auto_awesome_motion",
  // Android's own share mark, not iOS's box-and-arrow.
  "square.and.arrow.up": "share",
  "square.and.pencil": "edit_square",
  "stop.circle": "stop_circle",
  "stop.fill": "stop",
  tablecells: "table",
  terminal: "terminal",
  "text.append": "playlist_add",
  "text.quote": "format_quote",
  trash: "delete",
  tv: "tv",
  waveform: "graphic_eq",
  "waveform.path.ecg": "monitor_heart",
  "wifi.slash": "wifi_off",
  xmark: "close",
};

/**
 * Names a menu row may carry (`NativeMenuIcon`, a link's or a message's actions) beyond those
 * `Symbol` draws. iOS hands any SF Symbol to its menu; Android draws these.
 */
const menuOnlyMaterialSymbol = {
  "arrow.down.right.and.arrow.up.left": "close_fullscreen",
  "arrow.up.right": "open_in_new",
  "arrow.uturn.backward": "undo",
  "chevron.backward": "chevron_left",
  "chevron.forward": "chevron_right",
  "doc.on.clipboard": "content_paste",
  "doc.on.doc": "content_copy",
  "exclamationmark.bubble": "feedback",
  flag: "flag",
  "person.badge.key": "passkey",
  "plus.square.on.square": "library_add",
  "selection.pin.in.out": "select_all",
  star: "star",
  // Material has no crossed-out star; the row's words say which way it goes.
  "star.slash": "star",
  stop: "stop",
  "xmark.circle": "cancel",
} as const satisfies Record<Exclude<NativeMenuIcon, SFSymbolName>, AndroidSymbol> &
  Record<string, AndroidSymbol>;

/** The Material Symbol for a menu row's SF Symbol name, or none where Android has no counterpart. */
export function androidMenuSymbol(name: string): AndroidSymbol | undefined {
  return (
    (androidMaterialSymbol as Readonly<Record<string, AndroidSymbol>>)[name] ??
    (menuOnlyMaterialSymbol as Readonly<Record<string, AndroidSymbol>>)[name]
  );
}
