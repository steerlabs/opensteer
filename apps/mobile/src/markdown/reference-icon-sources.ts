import type { ReferenceIconName } from "@opensteer/client/references";
import * as RN from "react-native";
import type { ImageSourcePropType } from "react-native";

/**
 * Bundled 48×48 monochrome template PNGs matching `symbol-art.ts` for native
 * `EnrichedMarkdownText` link pills, tinted per link state by the native renderer.
 */
const referenceIconAssets: Readonly<Record<ReferenceIconName, ImageSourcePropType>> = {
  activity: require("../../assets/reference-icons/activity.png") as number,
  bubble: require("../../assets/reference-icons/bubble.png") as number,
  clock: require("../../assets/reference-icons/clock.png") as number,
  desktop: require("../../assets/reference-icons/desktop.png") as number,
  file: require("../../assets/reference-icons/file.png") as number,
  folder: require("../../assets/reference-icons/folder.png") as number,
  hand: require("../../assets/reference-icons/hand.png") as number,
  hash: require("../../assets/reference-icons/hash.png") as number,
  image: require("../../assets/reference-icons/image.png") as number,
  link: require("../../assets/reference-icons/link.png") as number,
  note: require("../../assets/reference-icons/note.png") as number,
  paperclip: require("../../assets/reference-icons/paperclip.png") as number,
  people: require("../../assets/reference-icons/people.png") as number,
  quote: require("../../assets/reference-icons/quote.png") as number,
  reply: require("../../assets/reference-icons/reply.png") as number,
};

const resolvedUriCache = new Map<ReferenceIconName, string | undefined>();

export function referenceIconUri(name: ReferenceIconName): string | undefined {
  if (resolvedUriCache.has(name)) return resolvedUriCache.get(name);
  let uri: string | undefined;
  try {
    const resolveAssetSource =
      typeof RN.Image?.resolveAssetSource === "function" ? RN.Image.resolveAssetSource : null;
    uri = resolveAssetSource?.(referenceIconAssets[name])?.uri;
  } catch {
    uri = undefined;
  }
  resolvedUriCache.set(name, uri);
  return uri;
}
