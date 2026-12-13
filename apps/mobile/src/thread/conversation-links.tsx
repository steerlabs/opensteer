import {
  conversationComputerId,
  linkPlaces,
  pageOpenTarget,
  type HostClient,
  type LinkPlace,
} from "@opensteer/client/host";
import { classifyHref, PageOpenUrlSchema } from "@opensteer/core";
import { markdownLink } from "@opensteer/shared/markdownLinks";
import { useNavigation } from "@react-navigation/native";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import { useMemo, type ReactNode } from "react";
import { Alert, Linking, Platform } from "react-native";
import { openMobileTab } from "../browser/open-tab.js";
import { systemBrowserLabel } from "../browser/system-browser.js";
import { useHereDeviceId } from "../computers/here-device.js";
import { useReferenceNavigation } from "../markdown/reference-context.js";
import { computerSymbols } from "../screens/settings-model.js";
import { ConversationLinksContext, type ConversationLinks } from "./link-context.js";

/** The system's way, which is how every link opened before a phone could browse. */
export function openOutside(url: string): void {
  void Linking.openURL(url).catch(() => Alert.alert("Link could not be opened", url));
}

/** A link that names something in Opensteer: it opens here, never in a browser or the system. */
export function isInternalHref(href: string): boolean {
  const kind = classifyHref(href).kind;
  return kind === "reference" || kind === "file";
}

/** This phone, as its menu names it beside the computers. */
const hereName = Platform.OS === "ios" ? (Platform.isPad ? "iPad" : "iPhone") : "this phone";

/**
 * How links open in a conversation, and in what stands outside one (an app's
 * tab, a plugin's page): the same places, without a conversation's computer.
 */
export function ConversationLinksProvider(props: {
  readonly children: ReactNode;
  readonly deploymentId: string;
  readonly hostClient: HostClient;
  readonly threadId?: string | undefined;
  /** Before a link opens anywhere, for what stands over the screen a tab would open on. */
  readonly onOpen?: (() => void) | undefined;
}): ReactNode {
  const { deploymentId, hostClient, onOpen, threadId } = props;
  const navigation = useNavigation();
  const hereId = useHereDeviceId(deploymentId);
  const references = useReferenceNavigation();
  const links = useMemo((): ConversationLinks => {
    const places = (url: string) => {
      const snapshot = hostClient.getSnapshot();
      return linkPlaces(snapshot, {
        conversationRunnerId:
          threadId === undefined ? null : conversationComputerId(snapshot, threadId),
        hereId,
        url,
      });
    };
    let cachedMenuKey = "";
    let cachedMachines: unknown = null;
    let cachedHomes: unknown = null;
    let cachedEnvironments: unknown = null;
    let cachedThreads: unknown = null;
    const menuSignature = (): string => {
      const snapshot = hostClient.getSnapshot();
      if (
        snapshot.machines === cachedMachines &&
        snapshot.browserProfileHomes === cachedHomes &&
        snapshot.environments === cachedEnvironments &&
        snapshot.threads === cachedThreads
      ) {
        return cachedMenuKey;
      }
      cachedMachines = snapshot.machines;
      cachedHomes = snapshot.browserProfileHomes;
      cachedEnvironments = snapshot.environments;
      cachedThreads = snapshot.threads;
      const { hold } = linkPlaces(snapshot, {
        conversationRunnerId:
          threadId === undefined ? null : conversationComputerId(snapshot, threadId),
        hereId,
        url: "https://example.invalid",
      });
      cachedMenuKey = hold
        .map(
          (place) =>
            `${place.id}\u001f${place.here ? "1" : "0"}\u001f${place.name}\u001f${place.glyph}`,
        )
        .join("\u001e");
      return cachedMenuKey;
    };
    /**
     * A reply link shows its opening screen over this conversation; anything it can't open goes to
     * the system's browser instead.
     */
    const openOn = (url: string, place: LinkPlace): void => {
      onOpen?.();
      // Only an address a tab can open goes to one; anything else is the system browser's.
      if (!PageOpenUrlSchema.safeParse(url).success) {
        openOutside(url);
        return;
      }
      void openMobileTab({
        navigation,
        hostClient,
        deploymentId,
        ...(threadId === undefined ? {} : { threadId }),
        target: pageOpenTarget(place.target, url, hostClient.getSnapshot().machines),
        address: url,
        failed: () => openOutside(url),
      });
    };
    return {
      open: (url) => {
        if (isInternalHref(url)) {
          void references?.open(url);
          return;
        }
        const tap = places(url).tap;
        if (tap !== null) openOn(url, tap);
        else {
          onOpen?.();
          openOutside(url);
        }
      },
      menu: ({ href: url }) => {
        if (isInternalHref(url))
          return references === null
            ? []
            : [
                { group: 0, id: "open", image: "arrow.up.right", title: "Open" },
                { group: 1, id: "copy", image: "doc.on.doc", title: "Copy" },
              ];
        const { hold } = places(url);
        if (hold.length === 0) return [];
        return [
          ...hold.map((place) => ({
            group: 0,
            id: `open:${place.id}`,
            image: computerSymbols[place.glyph],
            title: `Open on ${place.here ? hereName : place.name}`,
          })),
          { group: 0, id: "outside", image: "safari", title: systemBrowserLabel },
          { group: 1, id: "copy-link", image: "link", title: "Copy link" },
        ];
      },
      act: ({ href: url, label }, id) => {
        if (isInternalHref(url)) {
          if (id === "open") void references?.open(url);
          // The person's own clipboard keeps the link as written.
          else if (id === "copy")
            void Clipboard.setStringAsync(markdownLink(label, url)).then(
              () => Haptics.selectionAsync(),
              noop,
            );
          return;
        }
        if (id === "outside") openOutside(url);
        else if (id === "copy-link")
          void Clipboard.setStringAsync(url).then(() => Haptics.selectionAsync(), noop);
        else {
          const place = places(url).hold.find((candidate) => `open:${candidate.id}` === id);
          if (place) openOn(url, place);
        }
      },
      menuKey: menuSignature,
      subscribeMenu: (listener) => {
        let current = menuSignature();
        return hostClient.subscribe(() => {
          const next = menuSignature();
          if (next === current) return;
          current = next;
          listener();
        });
      },
    };
  }, [deploymentId, hereId, hostClient, navigation, onOpen, references, threadId]);
  return (
    <ConversationLinksContext.Provider value={links}>
      {props.children}
    </ConversationLinksContext.Provider>
  );
}

function noop(): void {}
