import { useTranscriptRun } from "@opensteer/client/react";
import {
  fileIcon,
  referenceIcon,
  tabReferenceState,
  type ReferenceIconName,
} from "@opensteer/client/references";
import { classifyHref, type ClassifiedHref } from "@opensteer/core";
import { useCallback, useContext, useMemo, useSyncExternalStore } from "react";
import { Alert, Linking, Platform, useWindowDimensions } from "react-native";
import type {
  LinkContextMenuItem,
  LinkPillContent,
  MarkdownLinkOccurrence,
  MarkdownStyle,
} from "react-native-enriched-markdown";
import { color, material, radius } from "../theme.js";
import { useConversationLinks, type LinkAction } from "../thread/link-context.js";
import type { PreparedLink } from "./prepare-markdown.js";
import { ReferenceVisibility, useReferenceNavigation } from "./reference-context.js";
import { referenceIconUri } from "./reference-icon-sources.js";

function exactLinkPattern(href: string): string {
  return `^${href.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}$`;
}

function fileChipLabel(
  file: Extract<ReturnType<typeof classifyHref>, { kind: "file" }>["file"],
  written?: string,
  keepOccurrenceLabel = false,
): {
  readonly icon: ReferenceIconName;
  readonly label?: string;
} {
  const name = file.path.split(/[\\/]/u).filter(Boolean).at(-1) ?? file.path;
  const position =
    file.line === undefined
      ? ""
      : `:${file.line}${file.column === undefined ? (file.endLine === undefined ? "" : `-${file.endLine}`) : `:${file.column}`}`;
  if (file.path.includes(" ")) {
    if (keepOccurrenceLabel) return { icon: fileIcon(name) };
    const cleaned = written?.replaceAll("\u001e", "").replaceAll("\u001f", "").trim();
    const text =
      cleaned && position && cleaned.endsWith(position)
        ? cleaned.slice(0, -position.length)
        : cleaned;
    return { icon: fileIcon(name), label: `${text || file.path}${position}` };
  }
  return { icon: fileIcon(name), label: `${name}${position}` };
}

interface ResolvedChip {
  readonly gone: boolean;
  readonly icon: ReferenceIconName;
  readonly label?: string;
}

/**
 * Subscribes to live reference and tab states for every Opensteer internal link
 * present in a Markdown message, respecting `ReferenceVisibility` so folded
 * messages don't trigger look-ups until revealed.
 */
function noop(): void {}

function useResolvedChips(
  links: readonly PreparedLink[],
  visible: boolean,
): ReadonlyMap<string, ResolvedChip> {
  const navigation = useReferenceNavigation();
  const client = navigation?.context.client ?? null;

  const classified = useMemo(() => {
    const entries: {
      readonly href: string;
      readonly fallback: string;
      multipleLabels: boolean;
      readonly kind: "file" | "reference";
      readonly reference?: Extract<ClassifiedHref, { kind: "reference" }>["reference"];
      readonly file?: Extract<ClassifiedHref, { kind: "file" }>["file"];
    }[] = [];
    if (navigation === null) return entries;
    const byUrl = new Map<string, (typeof entries)[number]>();
    for (const link of links) {
      const existing = byUrl.get(link.url);
      if (existing) {
        if (link.label.trim() !== existing.fallback.trim()) existing.multipleLabels = true;
        continue;
      }
      const parsed = classifyHref(link.url);
      if (parsed.kind === "reference") {
        const entry = {
          href: link.url,
          fallback: link.label,
          multipleLabels: false,
          kind: "reference" as const,
          reference: parsed.reference,
        };
        byUrl.set(link.url, entry);
        entries.push(entry);
      } else if (parsed.kind === "file") {
        const entry = {
          href: link.url,
          fallback: link.label,
          multipleLabels: false,
          kind: "file" as const,
          file: parsed.file,
        };
        byUrl.set(link.url, entry);
        entries.push(entry);
      }
    }
    return entries;
  }, [links, navigation]);

  const refIds = useMemo(
    () =>
      classified
        .filter((entry) => entry.kind === "reference" && entry.reference?.kind !== "tab")
        .map((entry) => entry.reference!.id),
    [classified],
  );
  const hasTabs = useMemo(
    () => classified.some((entry) => entry.kind === "reference" && entry.reference?.kind === "tab"),
    [classified],
  );

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (client === null) return () => {};
      const unsubscribes: (() => void)[] = [];
      for (const id of refIds) {
        unsubscribes.push(client.references.subscribe(id, onStoreChange, { enabled: visible }));
      }
      if (hasTabs) {
        unsubscribes.push(client.getSnapshot().tabs.subscribe(onStoreChange));
      }
      return () => {
        for (const unsubscribe of unsubscribes) unsubscribe();
      };
    },
    [client, hasTabs, refIds, visible],
  );

  const signature = useSyncExternalStore(
    subscribe,
    () => {
      if (classified.length === 0) return "";
      const tabs = hasTabs && client !== null ? client.getSnapshot().tabs : null;
      return classified
        .map((entry) => {
          if (entry.kind === "file") {
            const written = entry.fallback === entry.href ? undefined : entry.fallback;
            const { icon, label } = fileChipLabel(entry.file!, written, entry.multipleLabels);
            return `${entry.href}\u001f0\u001f${icon}\u001f${label ?? ""}`;
          }
          const ref = entry.reference!;
          if (ref.kind === "tab") {
            const state = tabs ? tabReferenceState(tabs, ref.id) : { state: "unresolved" as const };
            const gone = state.state === "unavailable";
            const label =
              state.state === "available"
                ? state.tab.title.trim() || entry.fallback
                : entry.fallback;
            return `${entry.href}\u001f${gone ? "1" : "0"}\u001flink\u001f${label}`;
          }
          const state =
            client !== null ? client.references.read(ref.id) : { state: "unresolved" as const };
          const gone = state.state === "unavailable";
          const label = state.state === "available" ? state.value.title : entry.fallback;
          return `${entry.href}\u001f${gone ? "1" : "0"}\u001f${referenceIcon(ref.kind)}\u001f${label}`;
        })
        .join("\u001e");
    },
    () => "",
  );

  return useMemo(() => {
    const map = new Map<string, ResolvedChip>();
    if (signature === "") return map;
    for (const record of signature.split("\u001e")) {
      const [href, goneFlag, icon, label] = record.split("\u001f");
      if (href !== undefined && icon !== undefined && label !== undefined) {
        map.set(href, {
          gone: goneFlag === "1",
          icon: icon as ReferenceIconName,
          ...(label === "" ? {} : { label }),
        });
      }
    }
    return map;
  }, [signature]);
}

export interface MarkdownLinkPresentation {
  readonly linkContextMenuItems: Record<string, LinkContextMenuItem[]> | undefined;
  readonly linkPillContent: Record<string, LinkPillContent> | undefined;
  readonly linkVariants: MarkdownStyle["linkVariants"];
  readonly menuFor: (href: string) => readonly LinkAction[];
  readonly openLink: (href: string) => void;
  readonly performMenuAction: (href: string, actionId: string) => void;
}

export function useMarkdownLinks(
  initialLinks: readonly PreparedLink[],
  nativeLinks: readonly MarkdownLinkOccurrence[],
): MarkdownLinkPresentation {
  const navigation = useReferenceNavigation();
  const visible = useContext(ReferenceVisibility);
  const conversationLinks = useConversationLinks();
  const { fontScale, width } = useWindowDimensions();

  // Merge synchronously extracted links (frame 1) with native-reported links (including bare autolinks).
  const links = useMemo<readonly PreparedLink[]>(() => {
    if (nativeLinks.length === 0) return initialLinks;
    const initialUrls = new Set(initialLinks.map((link) => link.url));
    const extra: PreparedLink[] = [];
    for (const link of nativeLinks) {
      if (!initialUrls.has(link.url)) extra.push({ label: link.label || link.url, url: link.url });
    }
    return extra.length === 0 ? initialLinks : [...initialLinks, ...extra];
  }, [initialLinks, nativeLinks]);

  const labels = useMemo(() => {
    const map = new Map<string, string>();
    for (const link of links) {
      if (!map.has(link.url)) map.set(link.url, link.label);
    }
    return map;
  }, [links]);

  const chips = useResolvedChips(links, visible);
  const pillMaxWidth = Math.max(96, Math.min(width - 112, 240 * fontScale));

  const linkVariants = useMemo<MarkdownStyle["linkVariants"]>(() => {
    if (chips.size === 0) return undefined;
    const variants: NonNullable<MarkdownStyle["linkVariants"]> = {};
    for (const [href, chip] of chips) {
      variants[exactLinkPattern(href)] = {
        backgroundColor: chip.gone ? "transparent" : material.quiet.backgroundColor,
        color: chip.gone ? color.muted : color.text,
        pill: {
          borderColor: chip.gone ? color.lineStrong : color.line,
          borderRadius: radius.full,
          borderWidth: 1,
          maxWidth: pillMaxWidth,
          paddingHorizontal: 7,
          paddingVertical: 1,
        },
        underline: false,
      };
    }
    return variants;
  }, [chips, pillMaxWidth]);

  const linkPillContent = useMemo<Record<string, LinkPillContent> | undefined>(() => {
    if (chips.size === 0) return undefined;
    const content: Record<string, LinkPillContent> = {};
    for (const [href, chip] of chips) {
      const iconUri = referenceIconUri(chip.icon);
      content[href] = {
        ...(chip.label === undefined ? {} : { label: chip.label }),
        ...(iconUri === undefined
          ? {}
          : {
              iconTintColor: chip.gone ? color.mutedDim : color.textSoft,
              iconUri,
            }),
      };
    }
    return content;
  }, [chips]);

  const run = useTranscriptRun();
  const openLink = useCallback(
    (href: string): void => {
      const parsed = classifyHref(href);
      switch (parsed.kind) {
        case "reference":
          if (navigation === null || chips.get(href)?.gone === true) return;
          void navigation.open(href);
          return;
        case "file":
          if (navigation === null) return;
          void navigation.open(href, run.runId);
          return;
        case "web":
        case "mail":
          if (conversationLinks !== null) conversationLinks.open(parsed.url);
          else
            void Linking.openURL(parsed.url).catch(() =>
              Alert.alert("Link could not be opened", parsed.url),
            );
          return;
        case "none":
          return;
      }
    },
    [chips, conversationLinks, navigation, run],
  );

  const menuFor = useCallback(
    (href: string): readonly LinkAction[] => {
      if (conversationLinks === null) return [];
      const parsed = classifyHref(href);
      if (parsed.kind === "none") return [];
      if (parsed.kind === "reference" && (navigation === null || chips.get(href)?.gone === true)) {
        return [];
      }
      if (parsed.kind === "file" && navigation === null) return [];
      return conversationLinks.menu({ href, label: labels.get(href) ?? href });
    },
    [chips, conversationLinks, labels, navigation],
  );

  const performMenuAction = useCallback(
    (href: string, actionId: string): void => {
      if (conversationLinks === null) return;
      conversationLinks.act({ href, label: labels.get(href) ?? href }, actionId);
    },
    [conversationLinks, labels],
  );

  const hasWebLinks = useMemo(
    () =>
      links.some((link) => {
        const kind = classifyHref(link.url).kind;
        return kind === "web" || kind === "mail";
      }),
    [links],
  );
  const subscribeMenu = useCallback(
    (onStoreChange: () => void) => {
      if (Platform.OS !== "ios" || !hasWebLinks || conversationLinks?.subscribeMenu === undefined) {
        return noop;
      }
      return conversationLinks.subscribeMenu(onStoreChange);
    },
    [conversationLinks, hasWebLinks],
  );
  const menuKey = useSyncExternalStore(
    subscribeMenu,
    () => (Platform.OS === "ios" && hasWebLinks ? (conversationLinks?.menuKey?.() ?? "") : ""),
    () => "",
  );

  const linkContextMenuItems = useMemo<Record<string, LinkContextMenuItem[]> | undefined>(() => {
    if (Platform.OS !== "ios" || conversationLinks === null || links.length === 0) return undefined;
    const menus: Record<string, LinkContextMenuItem[]> = {};
    let count = 0;
    for (const link of links) {
      const actions = menuFor(link.url);
      if (actions.length === 0) continue;
      menus[exactLinkPattern(link.url)] = actions.map((action) => ({
        icon: action.image,
        onPress: () => performMenuAction(link.url, action.id),
        text: action.title,
      }));
      count += 1;
    }
    return count > 0 ? menus : undefined;
  }, [conversationLinks, links, menuFor, menuKey, performMenuAction]);

  return {
    linkContextMenuItems,
    linkPillContent,
    linkVariants,
    menuFor,
    openLink,
    performMenuAction,
  };
}
