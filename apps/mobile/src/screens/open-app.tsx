import {
  displayAddress,
  newTabProfiles,
  newTabTarget,
  normalizeNavigationInput,
  pageOpenTarget,
  sameIdentity,
  startPageChoice,
  startPageIndex,
  startPageResults,
  type BrowserIdentityChoice,
  type HostClient,
  type HostSnapshot,
  type StartPageGroup,
  type StartPageProfileChoice,
  type StartPageResult,
  type TabStore,
  webSearchUrl,
} from "@opensteer/client/host";
import { browserPoolRefusalWords } from "@opensteer/client/feedback";
import { computerNotReadyStatus, computerReasonWords } from "@opensteer/client/integrations";
import { useHostSelector, usePlaceList } from "@opensteer/client/react";
import { DeviceIdSchema, type TabId, type TabTarget } from "@opensteer/core";
import type { ApprovedComputerApp, OwnerWindowInfo } from "@opensteer/protocol";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  ActivityIndicator,
  Image,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
  type LayoutChangeEvent,
} from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import Animated from "react-native-reanimated";
import { tabRoute } from "../browser/surface-route.js";
import { MacAppIcon } from "../computers/app-mark.js";
import { useHereDeviceId } from "../computers/here-device.js";
import {
  color,
  controlFontScaleLimit,
  material,
  radius,
  space,
  touchTarget,
  type,
} from "../theme.js";
import { NativeMenu } from "../thread/composer-menu.js";
import { PlaceMark } from "../thread/shelf/place-mark.js";
import { ActionLine, type ActionLineValue } from "../ui/action-line.js";
import { AddressText } from "../ui/address-text.js";
import { readLine, useScreenAction, useScreenRead } from "../ui/client-feedback.js";
import { GlassSurface } from "../ui/glass.js";
import { useKeyboardVisible } from "../ui/keyboard.js";
import { appear } from "../ui/motion.js";
import { useMobileState } from "../ui/mobile-client-context.js";
import { useContentInsets } from "../ui/pane.js";
import { PlaceholderRows } from "../ui/placeholder.js";
import { AppText } from "../ui/primitives.js";
import { Symbol, type SFSymbolName } from "../ui/symbol.js";

export type OpenAppScreenProps = StaticScreenProps<{
  readonly deploymentId: string;
  readonly guest?: boolean;
}>;

/**
 * New tab: one field for websites, searches, open tabs and the person's own Mac apps and Agent
 * Phones, at the foot of the screen where a thumb is, with the profile it browses as just above
 * it. Before anything is typed it shows two quiet things: the sites this profile visited lately,
 * and the apps and phones it can open, those already open first. Typing replaces them with what
 * matches. A choice opens as a tab in the one list and shows it over the screen this came from;
 * the Host reuses a window's or phone's one tab, so nothing opens twice. Approving an app stays on
 * its Mac.
 */
export function OpenAppScreen(props: OpenAppScreenProps): ReactNode {
  const { deploymentId, guest } = props.route.params;
  const { selection } = useMobileState();
  if (selection.deploymentId !== deploymentId || selection.hostClient === null) return null;
  return (
    <OpenApp deploymentId={deploymentId} guest={guest === true} hostClient={selection.hostClient} />
  );
}

/** An app's windows as its Mac last said, or null while unknown or unreadable. */
type Windows = ReadonlyMap<string, readonly OwnerWindowInfo[] | null>;

/** Which apps the grid shows: every one, one computer's, or the phones. */
type DeviceFilter = "all" | "phones" | { readonly machineId: string };

/** What is opening, so its tile says so and a refusal can name it. */
interface Opening {
  readonly key: string;
  readonly name: string;
  readonly machineId: string | null;
  readonly phone: boolean;
}

const selectMachines = (snapshot: HostSnapshot) => snapshot.machines;
const selectConnection = (snapshot: HostSnapshot) => snapshot.connection;
const selectProfiles = (snapshot: HostSnapshot) => snapshot.browserProfiles;
const selectHomes = (snapshot: HostSnapshot) => snapshot.browserProfileHomes;
const selectBrowsing = (snapshot: HostSnapshot) => snapshot.browserAvailable;

/** The narrowest a tile is drawn before the grid takes one fewer across. */
const tileLeast = 72;
const tileGap = space[8];
const sheetEdge = space[16];

/** Four tiles across on any phone, and one more for each tile's width a wider window adds. */
export function tileColumns(width: number): number {
  return Math.max(4, Math.floor((width - 2 * sheetEdge + tileGap) / (tileLeast + tileGap)));
}

function OpenApp(props: {
  readonly deploymentId: string;
  readonly guest: boolean;
  readonly hostClient: HostClient;
}) {
  const { deploymentId, hostClient } = props;
  const navigation = useNavigation();
  const insets = useContentInsets();
  const keyboardVisible = useKeyboardVisible();
  const machines = useHostSelector(hostClient, selectMachines);
  const openKeys = useOpenTabKeys(hostClient.getSnapshot().tabs);
  const browserProfiles = useHostSelector(hostClient, selectProfiles);
  const browserProfileHomes = useHostSelector(hostClient, selectHomes);
  const browsing = useHostSelector(hostClient, selectBrowsing);
  const connection = useHostSelector(hostClient, selectConnection);
  const hereId = useHereDeviceId(deploymentId);
  const approved = useScreenRead(hostClient, {
    key: "approved-computer-apps",
    label: "your apps",
    read: () => hostClient.listApprovedComputerApps(),
  });
  const approvedApps = approved.data;
  const [windows, setWindows] = useState<Windows>(new Map());
  const [opening, setOpening] = useState<Opening | null>(null);
  const [query, setQuery] = useState("");
  const [width, setWidth] = useState<number | null>(null);
  const columns = width === null ? 4 : tileColumns(width);
  const measure = useCallback(
    (event: LayoutChangeEvent) => setWidth(Math.round(event.nativeEvent.layout.width)),
    [],
  );
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // The profile a site opens as: Guest where asked for, else the person's last choice, kept for
  // the next new tab once something opens with it.
  const [choice, setChoice] = useState<BrowserIdentityChoice>(() =>
    props.guest
      ? { kind: "guest" }
      : startPageChoice({ lastChoice: hostClient.browserPreferences.lastBrowsingChoice }),
  );
  const pick = useCallback(
    (identity: BrowserIdentityChoice) => {
      setChoice(identity);
      hostClient.browserPreferences.lastBrowsingChoice = identity;
    },
    [hostClient],
  );
  const profileId = choice.kind === "profile" ? choice.profileId : null;

  // Regrouped as the computers change; a streamed reply leaves them, and this, alone.
  const snapshot = useMemo(
    () => ({
      ...hostClient.getSnapshot(),
      browserProfileHomes,
      browserProfiles,
      connection,
      machines,
    }),
    [browserProfileHomes, browserProfiles, connection, hostClient, machines],
  );
  const typing = query.trim() !== "";
  // Open tabs are read only while typing, the one time they are searched.
  const places = usePlaceList(hostClient, typing);
  const index = useMemo(
    () =>
      startPageIndex({
        approvedApps: approvedApps ?? [],
        choice,
        localMachineId: hereId,
        places,
        snapshot,
      }),
    [approvedApps, choice, hereId, places, snapshot],
  );
  const groups = index.groups;

  // Every profile the Host lists, and Guest: this device's first.
  const profiles = useMemo(
    () => (browsing ? newTabProfiles(snapshot, index.profiles, hereId) : []),
    [browsing, hereId, index.profiles, snapshot],
  );
  const selected =
    profiles.find((profile) => sameIdentity(profile.identity, choice)) ?? profiles[0] ?? null;

  // The profile's history: read while this page is open, and redrawn as it arrives.
  const history = hostClient.browserHistory;
  const revision = useSyncExternalStore(
    history.subscribe,
    history.getRevision,
    history.getRevision,
  );
  useEffect(() => {
    if (browsing) void history.load(profileId);
  }, [browsing, history, profileId]);
  const recents = useMemo(() => {
    const seen = new Set<string>();
    return history.entries(profileId).flatMap((entry) => {
      let origin: string;
      try {
        origin = new URL(entry.url).origin;
      } catch {
        return [];
      }
      if (seen.has(origin)) return [];
      seen.add(origin);
      return [origin];
    });
  }, [history, profileId, revision]);
  const results = useMemo(
    () =>
      typing
        ? startPageResults(index, {
            choice,
            history: history.entries(profileId),
            includeApps: true,
            query,
          })
        : [],
    // Each history change may bring new matches.
    [choice, history, index, profileId, query, revision, typing],
  );

  // Each ready Mac app's windows, asked only when approved apps or computer readiness change
  // (never repeated on unrelated tab updates while searching).
  const readyAppTargets = useMemo(() => {
    const list: {
      readonly connectionId: string;
      readonly machineId: string;
      readonly app: Extract<ApprovedComputerApp["target"], { kind: "app" }>["app"];
    }[] = [];
    for (const group of groups) {
      if (group.kind !== "apps" || group.readiness !== null) continue;
      for (const app of group.items) {
        if (app.target.kind === "app") {
          list.push({
            app: app.target.app,
            connectionId: app.connectionId,
            machineId: app.machineId,
          });
        }
      }
    }
    return list;
  }, [groups]);
  const readyAppsKey = useMemo(
    () =>
      readyAppTargets
        .map((item) => `${item.machineId}:${item.connectionId}:${item.app.bundleId}`)
        .join("\n"),
    [readyAppTargets],
  );
  const readyAppsRef = useRef(readyAppTargets);
  readyAppsRef.current = readyAppTargets;
  useEffect(() => {
    let current = true;
    for (const item of readyAppsRef.current) {
      // Each window by its opaque handle, so a pick opens exactly that window.
      void hostClient.listComputerAppWindows(item.machineId, item.app).then(
        (list) => {
          if (current) setWindows((held) => new Map(held).set(item.connectionId, list));
        },
        () => {
          if (current) setWindows((held) => new Map(held).set(item.connectionId, null));
        },
      );
    }
    return () => {
      current = false;
    };
  }, [hostClient, readyAppsKey]);

  const stillHere = useCallback(
    () =>
      mounted.current &&
      navigation.isFocused() &&
      hostClient.getSnapshot().deploymentId === deploymentId,
    [deploymentId, hostClient, navigation],
  );
  const show = useCallback(
    (tabId: TabId) => {
      // This page goes first, so the tab opens over the screen it came from.
      navigation.goBack();
      navigation.dispatch(StackActions.push("WorkspaceBrowser", tabRoute(deploymentId, tabId)));
    },
    [deploymentId, navigation],
  );
  // Opening makes a tab; a lost answer may have made one, which the tab list then shows.
  const opener = useScreenAction<TabTarget, void>(hostClient, "open-app-sheet", {
    label: "open it",
    done: "opened",
    happened: "it opened",
    execute: async (target) => {
      const tab = await hostClient.openTab(target);
      if (stillHere()) show(tab.tabId);
    },
  });
  /** Opens the target as a tab and shows it, unless the person left meanwhile. */
  const openTarget = useCallback(
    async (target: TabTarget, key: string, name: string, phone: boolean) => {
      const machineId = "computerId" in target ? target.computerId : null;
      setOpening({ key, machineId: machineId ?? null, name, phone });
      await opener.run(target);
    },
    [opener],
  );
  const line = useMemo((): ActionLineValue | null => {
    const { outcome, issue } = opener.state;
    // The target computer's own reason, said about it, where the Host gave one.
    if (outcome?.kind === "rejected" && issue?.reason !== undefined && opening !== null) {
      const poolWords = browserPoolRefusalWords(issue.reason);
      if (poolWords) {
        return {
          key: `rejected:${issue.reason}`,
          text: poolWords,
          tone: "danger",
          haptic: "error",
        };
      }
      const machine = hostClient.getSnapshot().machines.find(({ id }) => id === opening.machineId);
      return {
        key: `rejected:${issue.reason}`,
        text: computerReasonWords(issue.reason, {
          machine: machine?.name ?? "This computer",
          phone: opening.phone,
          target: opening.name,
        }),
        tone: "danger",
        haptic: "error",
      };
    }
    return opener.line;
  }, [hostClient, opener.line, opener.state, opening]);
  const openingKey = opener.running ? (opening?.key ?? null) : null;

  /** A site or a search, as the chosen profile, where a new tab of that profile opens. */
  const openUrl = useCallback(
    (url: string, key: string) => {
      if (selected === null || !selected.available) return;
      hostClient.browserPreferences.lastBrowsingChoice = choice;
      const input = newTabTarget({ browserProfileHomes, machines }, choice, hereId);
      void openTarget(pageOpenTarget(input, url, machines), key, "The new tab", false);
    },
    [browserProfileHomes, choice, hereId, hostClient, machines, openTarget, selected],
  );
  const submit = useCallback(() => {
    if (openingKey !== null || !typing) return;
    // What is typed opens as a site where it reads as an address, else as a search.
    const url = normalizeNavigationInput(query);
    if (url !== null) openUrl(url, "address");
  }, [openUrl, openingKey, query, typing]);
  const choose = useCallback(
    (result: StartPageResult) => {
      if (!result.available || result.notReady !== undefined || openingKey !== null) return;
      const { action } = result;
      if (action.kind === "switch-to-place") show(action.placeKey as TabId);
      else if (action.kind === "open-tab")
        void openTarget(action.target, result.key, result.title, result.kind === "phone");
      else if (action.kind === "open-url") openUrl(action.url, result.key);
      else openUrl(webSearchUrl(action.query), result.key);
    },
    [openTarget, openUrl, openingKey, show],
  );
  const open = useCallback(
    (app: ApprovedComputerApp, target: TabTarget, key: string) =>
      void openTarget(target, key, app.name, app.target.kind === "phone"),
    [openTarget],
  );

  // The chrome at the foot: its height is the page's foot, so nothing is left under it.
  const [footHeight, setFootHeight] = useState(touchTarget + space[48]);
  const measureFoot = useCallback(
    (event: LayoutChangeEvent) => setFootHeight(Math.round(event.nativeEvent.layout.height)),
    [],
  );

  return (
    <KeyboardAvoidingView
      automaticOffset
      behavior={Platform.OS === "ios" ? "padding" : "height"}
      style={[styles.sheet, { paddingTop: insets.top }]}
    >
      <View style={styles.flex}>
        <View style={styles.top}>
          <View accessibilityRole="header">
            <AppText
              maxFontSizeMultiplier={controlFontScaleLimit}
              role="secondaryMedium"
              tone="muted"
            >
              New tab
            </AppText>
          </View>
          <Pressable
            accessibilityLabel="Cancel"
            accessibilityRole="button"
            hitSlop={space[8]}
            onPress={() => navigation.goBack()}
            style={({ pressed }) => [styles.cancel, pressed && styles.dimmed]}
          >
            <AppText
              maxFontSizeMultiplier={controlFontScaleLimit}
              role="secondaryMedium"
              tone="ember"
            >
              Cancel
            </AppText>
          </Pressable>
        </View>
        <ScrollView
          contentContainerStyle={[styles.page, { paddingBottom: footHeight + space[16] }]}
          keyboardDismissMode="on-drag"
          keyboardShouldPersistTaps="handled"
          onLayout={measure}
          style={styles.flex}
        >
          {typing ? (
            <Matches
              hostClient={hostClient}
              onChoose={choose}
              opening={openingKey}
              profileId={profileId}
              results={results}
            />
          ) : (
            <>
              {!browsing || recents.length === 0 ? null : (
                <RecentSites
                  columns={columns}
                  disabled={openingKey !== null || selected?.available !== true}
                  hostClient={hostClient}
                  onOpen={(origin) => openUrl(origin, `recent:${origin}`)}
                  opening={openingKey}
                  origins={recents}
                  profileId={profileId}
                />
              )}
              {approvedApps === null ? (
                approved.status === "failed" ? (
                  <ActionLine line={readLine(approved, approved.refresh)!} />
                ) : (
                  <PlaceholderRows />
                )
              ) : (
                <AppsAndDevices
                  columns={columns}
                  groups={groups}
                  hostClient={hostClient}
                  onOpen={open}
                  openKeys={openKeys}
                  opening={openingKey}
                  windows={windows}
                />
              )}
              {approvedApps !== null &&
              groups.length === 0 &&
              (!browsing || recents.length === 0) ? (
                <View style={styles.empty}>
                  <AppText role="secondary" style={styles.centred} tone="muted">
                    {browsing
                      ? "Type a website or a search below."
                      : "On your Mac, choose the apps Opensteer may use. They appear here to open from your phone."}
                  </AppText>
                </View>
              ) : null}
            </>
          )}
        </ScrollView>
        <View
          onLayout={measureFoot}
          pointerEvents="box-none"
          style={[
            styles.foot,
            { paddingBottom: keyboardVisible ? space[8] : Math.max(insets.bottom, space[12]) },
          ]}
        >
          {line === null ? null : (
            <View style={styles.footLine}>
              <ActionLine line={line} onDismiss={opener.dismiss} />
            </View>
          )}
          {selected === null ? null : (
            <ProfileChip onPick={pick} profiles={profiles} selected={selected} />
          )}
          <GlassSurface shape="capsule" style={styles.omnibox}>
            {openingKey === "address" ? (
              <ActivityIndicator color={color.muted} />
            ) : (
              <Symbol name="magnifyingglass" size={16} tint={color.muted} />
            )}
            <TextInput
              accessibilityLabel={browsing ? "Search, URL, or app" : "Search apps"}
              autoCapitalize="none"
              autoCorrect={false}
              clearButtonMode="while-editing"
              enterKeyHint="go"
              inputMode={browsing ? "url" : "search"}
              keyboardAppearance="dark"
              maxFontSizeMultiplier={controlFontScaleLimit}
              onChangeText={setQuery}
              onSubmitEditing={submit}
              placeholder={browsing ? "Search, URL, or app…" : "Search apps…"}
              placeholderTextColor={color.muted}
              returnKeyType="go"
              selectionColor={color.ember}
              style={styles.omniInput}
              value={query}
            />
          </GlassSurface>
        </View>
      </View>
    </KeyboardAvoidingView>
  );
}

/**
 * The profile a site opens as, above the field: its mark and name. A tap opens the profiles to
 * choose from, Guest last; the choice is kept for the next new tab.
 */
function ProfileChip(props: {
  readonly onPick: (identity: BrowserIdentityChoice) => void;
  readonly profiles: readonly StartPageProfileChoice[];
  readonly selected: StartPageProfileChoice;
}): ReactNode {
  const { presentation } = props.selected;
  const away = props.selected.device;
  return (
    <NativeMenu
      accessibilityHint="Chooses the profile new tabs browse as"
      accessibilityLabel={`Browse as ${presentation.name}`}
      options={props.profiles.map((profile) => ({
        disabled: !profile.available,
        id: profile.identity.kind === "guest" ? "guest" : profile.identity.profileId,
        label:
          profile.device === null
            ? profile.presentation.name
            : `${profile.presentation.name} · ${profile.device.name}`,
        onPress: () => props.onPick(profile.identity),
        selected: sameIdentity(profile.identity, props.selected.identity),
      }))}
      style={styles.chipMenu}
      title="Browse as"
    >
      <GlassSurface shape="capsule" style={styles.chip}>
        <ProfileDisc profile={props.selected} />
        <AppText
          maxFontSizeMultiplier={controlFontScaleLimit}
          numberOfLines={1}
          role="caption"
          style={styles.chipName}
        >
          {presentation.name}
        </AppText>
        {away === null ? null : (
          <AppText
            maxFontSizeMultiplier={controlFontScaleLimit}
            numberOfLines={1}
            role="caption"
            tone="muted"
          >
            {away.online ? away.name : `${away.name} · Offline`}
          </AppText>
        )}
        <Symbol name="chevron.down" size={11} tint={color.muted} weight="semibold" />
      </GlassSurface>
    </NativeMenu>
  );
}

function ProfileDisc(props: { readonly profile: StartPageProfileChoice }): ReactNode {
  const { presentation } = props.profile;
  return presentation.kind === "profile" ? (
    <View style={[styles.disc, material.mark, { backgroundColor: presentation.tint }]}>
      <AppText maxFontSizeMultiplier={1} role="caption" style={styles.discText}>
        {presentation.initial}
      </AppText>
    </View>
  ) : (
    <View style={[styles.disc, styles.guestDisc]}>
      <Symbol name="person.crop.circle" size={14} tint={color.textSoft} />
    </View>
  );
}

/** A section's quiet heading, with one action at its end where it has one. */
function SectionHead(props: {
  readonly action?: { readonly label: string; readonly onPress: () => void } | null;
  readonly title: string;
}): ReactNode {
  return (
    <View style={styles.sectionHead}>
      <View accessibilityRole="header" style={styles.flex}>
        <AppText
          maxFontSizeMultiplier={controlFontScaleLimit}
          role="caption"
          style={styles.sectionTitle}
          tone="muted"
        >
          {props.title}
        </AppText>
      </View>
      {props.action === undefined || props.action === null ? null : (
        <Pressable
          accessibilityRole="button"
          hitSlop={space[10]}
          onPress={props.action.onPress}
          style={({ pressed }) => pressed && styles.dimmed}
        >
          <AppText maxFontSizeMultiplier={controlFontScaleLimit} role="caption" tone="ember">
            {props.action.label}
          </AppText>
        </Pressable>
      )}
    </View>
  );
}

/** The sites the chosen profile visited lately, two rows of their icons, each opening its site. */
function RecentSites(props: {
  readonly columns: number;
  readonly disabled: boolean;
  readonly hostClient: HostClient;
  readonly onOpen: (origin: string) => void;
  readonly opening: string | null;
  readonly origins: readonly string[];
  readonly profileId: string | null;
}): ReactNode {
  const { columns, hostClient, profileId } = props;
  const history = hostClient.browserHistory;
  return (
    <Animated.View entering={appear} style={styles.section}>
      <SectionHead title="Recent sites" />
      <TileGrid>
        {props.origins.slice(0, columns * 2).map((origin) => {
          const host = displayAddress(origin);
          const busy = props.opening === `recent:${origin}`;
          return (
            <Tile
              accessibilityHint={`Opens ${host}`}
              accessibilityLabel={host}
              busy={busy}
              columns={columns}
              disabled={props.disabled}
              key={origin}
              label={
                <AddressText
                  maxFontSizeMultiplier={controlFontScaleLimit}
                  numberOfLines={1}
                  role="caption"
                  style={styles.tileLabel}
                  tone="soft"
                  value={host}
                />
              }
              onPress={() => props.onOpen(origin)}
            >
              <SiteTile
                favicon={history.icon(profileId, history.iconRef(profileId, origin))}
                host={host}
              />
            </Tile>
          );
        })}
      </TileGrid>
    </Animated.View>
  );
}

/** A site's icon on a tile, or its initial where it has none or while it decodes. */
function SiteTile(props: { readonly favicon: string | null; readonly host: string }): ReactNode {
  const [loaded, setLoaded] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const showImage = props.favicon !== null && failed !== props.favicon;
  const ready = showImage && loaded === props.favicon;
  return (
    <View style={styles.squircle}>
      {ready ? null : (
        <AppText maxFontSizeMultiplier={1} role="title" tone="soft">
          {props.host.charAt(0).toUpperCase()}
        </AppText>
      )}
      {showImage ? (
        <Image
          accessibilityIgnoresInvertColors
          onError={() => setFailed(props.favicon)}
          onLoad={() => setLoaded(props.favicon)}
          source={{ uri: props.favicon! }}
          style={[styles.favicon, styles.faviconOverlay, { opacity: ready ? 1 : 0 }]}
        />
      ) : null}
    </View>
  );
}

/**
 * The person's own Mac apps and Agent Phones, those already open first, two rows of them until
 * More shows the rest. Across several devices, pills narrow them to one; a computer that can't
 * open its apps now is one quiet line under them, saying why.
 */
function AppsAndDevices(props: {
  readonly columns: number;
  readonly groups: readonly StartPageGroup[];
  readonly hostClient: HostClient;
  readonly onOpen: (app: ApprovedComputerApp, target: TabTarget, key: string) => void;
  readonly openKeys: ReadonlySet<string>;
  readonly opening: string | null;
  readonly windows: Windows;
}): ReactNode {
  const { columns, groups, openKeys } = props;
  const [device, setDevice] = useState<DeviceFilter>("all");
  const [expanded, setExpanded] = useState(false);
  const ready = groups.filter((group) => group.readiness === null);
  const away = groups.filter((group) => group.readiness !== null);
  const computers = ready.filter((group) => group.kind === "apps");
  const phones = ready.some((group) => group.kind === "phone");
  const devices = computers.length + (phones ? 1 : 0);
  // A device that left keeps nothing narrowed.
  const filter =
    device === "all" ||
    (device === "phones" && phones) ||
    (typeof device === "object" && computers.some((group) => group.machineId === device.machineId))
      ? device
      : "all";
  const items = useMemo(() => {
    const shown = ready
      .filter((group) =>
        filter === "all"
          ? true
          : filter === "phones"
            ? group.kind === "phone"
            : group.kind === "apps" && group.machineId === filter.machineId,
      )
      .flatMap((group) => group.items);
    const open = shown.filter((app) => openKeys.has(openKey(app)));
    return [...open, ...shown.filter((app) => !openKeys.has(openKey(app)))];
  }, [filter, openKeys, ready]);
  const names = useMemo(() => {
    const counts = new Map<string, number>();
    for (const app of items) counts.set(app.name, (counts.get(app.name) ?? 0) + 1);
    return counts;
  }, [items]);
  if (groups.length === 0) return null;
  const cap = columns * 2;
  const folded = !expanded && items.length > cap;
  const visible = folded ? items.slice(0, cap - 1) : items;
  const machineName = (machineId: string) =>
    groups.find((group) => group.machineId === machineId)?.label ?? null;
  const awayWords = away
    .map((group) => {
      const status = computerNotReadyStatus(group.readiness!);
      return `${group.label} · ${status.label}`;
    })
    .join(", ");
  return (
    <Animated.View entering={appear} style={styles.section}>
      <SectionHead
        action={
          expanded && items.length > cap
            ? { label: "Show less", onPress: () => setExpanded(false) }
            : null
        }
        title="Apps & devices"
      />
      {devices < 2 ? null : (
        <ScrollView
          contentContainerStyle={styles.devicePills}
          horizontal
          keyboardShouldPersistTaps="handled"
          showsHorizontalScrollIndicator={false}
        >
          <DevicePill label="All" on={filter === "all"} onPress={() => setDevice("all")} />
          {computers.map((group) => (
            <DevicePill
              key={group.machineId}
              label={group.label}
              on={typeof filter === "object" && filter.machineId === group.machineId}
              onPress={() => setDevice({ machineId: group.machineId })}
            />
          ))}
          {phones ? (
            <DevicePill
              label="Phones"
              on={filter === "phones"}
              onPress={() => setDevice("phones")}
            />
          ) : null}
        </ScrollView>
      )}
      {items.length === 0 ? null : (
        <TileGrid>
          {visible.map((app) => (
            <AppTile
              app={app}
              columns={columns}
              disabled={props.opening !== null}
              hostClient={props.hostClient}
              key={app.connectionId}
              machine={(names.get(app.name) ?? 0) > 1 ? machineName(app.machineId) : null}
              onOpen={props.onOpen}
              open={openKeys.has(openKey(app))}
              opening={props.opening}
              windows={props.windows.get(app.connectionId)}
            />
          ))}
          {folded ? (
            <Tile
              accessibilityHint="Shows every app and phone"
              accessibilityLabel={`${items.length - visible.length} more`}
              columns={columns}
              label="More"
              onPress={() => setExpanded(true)}
            >
              <View style={[styles.squircle, styles.more]}>
                <AppText maxFontSizeMultiplier={1} role="secondaryMedium" tone="soft">
                  {`+${items.length - visible.length}`}
                </AppText>
              </View>
            </Tile>
          ) : null}
        </TileGrid>
      )}
      {away.length === 0 ? null : (
        <View accessibilityLabel={awayWords} style={styles.awayLine}>
          <View style={styles.awayDot} />
          <AppText
            maxFontSizeMultiplier={controlFontScaleLimit}
            role="caption"
            style={styles.flex}
            tone="muted"
          >
            {awayWords}
          </AppText>
        </View>
      )}
    </Animated.View>
  );
}

function DevicePill(props: {
  readonly label: string;
  readonly on: boolean;
  readonly onPress: () => void;
}): ReactNode {
  return (
    <Pressable
      accessibilityLabel={props.label}
      accessibilityRole="button"
      accessibilityState={{ selected: props.on }}
      hitSlop={space[8]}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.devicePill,
        props.on && styles.devicePillOn,
        pressed && styles.dimmed,
      ]}
    >
      <AppText
        maxFontSizeMultiplier={controlFontScaleLimit}
        numberOfLines={1}
        role="caption"
        tone={props.on ? "default" : "muted"}
      >
        {props.label}
      </AppText>
    </Pressable>
  );
}

/** Tiles in rows, each a column's width, so the last row keeps every tile's width. */
function TileGrid(props: { readonly children: ReactNode }): ReactNode {
  return <View style={styles.tiles}>{props.children}</View>;
}

/** One tile: its icon over its name. */
function Tile(props: {
  readonly accessibilityHint?: string;
  readonly accessibilityLabel: string;
  readonly busy?: boolean;
  readonly children: ReactNode;
  readonly columns: number;
  readonly disabled?: boolean;
  readonly label: ReactNode;
  readonly onPress: () => void;
}): ReactNode {
  return (
    <Pressable
      accessibilityHint={props.accessibilityHint}
      accessibilityLabel={props.accessibilityLabel}
      accessibilityRole="button"
      accessibilityState={{ busy: props.busy === true, disabled: props.disabled === true }}
      disabled={props.disabled === true}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.tile,
        { width: tileWidth(props.columns) },
        pressed && styles.pressed,
      ]}
    >
      <TileBody busy={props.busy === true} label={props.label}>
        {props.children}
      </TileBody>
    </Pressable>
  );
}

function TileBody(props: {
  readonly busy: boolean;
  readonly children: ReactNode;
  readonly label: ReactNode;
}): ReactNode {
  return (
    <>
      <View>
        {props.children}
        {props.busy ? (
          <View style={styles.tileBusy}>
            <ActivityIndicator color={color.text} />
          </View>
        ) : null}
      </View>
      {typeof props.label === "string" ? (
        <AppText
          maxFontSizeMultiplier={controlFontScaleLimit}
          numberOfLines={1}
          role="caption"
          style={styles.tileLabel}
          tone="soft"
        >
          {props.label}
        </AppText>
      ) : (
        props.label
      )}
    </>
  );
}

/** A tile's share of its row, as a percentage, never exceeding 100% across a full row. */
function tileWidth(columns: number): `${number}%` {
  return `${Math.floor(10000 / columns) / 100}%`;
}

/** What a tile says of an app's windows, for a screen reader: already open, or how many. */
function windowWords(
  windows: readonly OwnerWindowInfo[] | null | undefined,
  open: boolean,
): string | null {
  if (open) return "Open";
  if (windows === undefined || windows === null) return null;
  if (windows.length === 0) return "No windows open";
  if (windows.length === 1) return windows[0]!.title || "1 window";
  return `${windows.length} windows`;
}

/**
 * A Mac app or phone as a tile: its own icon, a green dot when it already has a tab, and how
 * many windows it has when that is more than one, which a tap then chooses between.
 */
const AppTile = memo(function AppTile(props: {
  readonly app: ApprovedComputerApp;
  readonly columns: number;
  readonly disabled: boolean;
  readonly hostClient: HostClient;
  /** The computer's name, where another of its apps has the same one. */
  readonly machine: string | null;
  readonly onOpen: (app: ApprovedComputerApp, target: TabTarget, key: string) => void;
  /** The phone, or one of this app's windows, already has a tab. */
  readonly open: boolean;
  readonly opening: string | null;
  readonly windows: readonly OwnerWindowInfo[] | null | undefined;
}): ReactNode {
  const { app, windows } = props;
  const busy = props.opening !== null && props.opening.startsWith(app.connectionId);
  const detail = app.target.kind === "phone" ? "Screen" : windowWords(windows, props.open);
  const label = [app.name, props.machine, detail].filter((part) => part !== null).join(", ");
  const many =
    app.target.kind === "app" && windows !== undefined && windows !== null && windows.length > 1;
  const icon = (
    <View>
      {app.target.kind === "app" ? (
        <MacAppIcon
          app={app.target.app}
          hostClient={props.hostClient}
          machineId={app.machineId}
          size={iconSide}
        />
      ) : (
        <View style={[styles.squircle, styles.phone]}>
          <Symbol name="smartphone" size={24} tint={color.textSoft} />
        </View>
      )}
      {many ? (
        <View style={styles.windowBadge}>
          <AppText maxFontSizeMultiplier={1} role="caption" style={styles.badgeText}>
            {String(windows.length)}
          </AppText>
        </View>
      ) : props.open ? (
        <View style={styles.openDot} />
      ) : null}
    </View>
  );
  // Several windows: the Mac's own list of them, as a native menu inside a full-width grid cell.
  if (many && app.target.kind === "app")
    return (
      <View style={[styles.tileCell, { width: tileWidth(props.columns) }]}>
        <NativeMenu
          accessibilityHint="Choose a window to open"
          accessibilityLabel={label}
          disabledReason={props.disabled ? `${app.name} can’t be opened right now.` : null}
          onPresent={noop}
          onSettle={noop}
          options={windows.map((window) => ({
            id: window.windowId,
            label: window.title || "Untitled window",
            onPress: () =>
              props.onOpen(app, rowTarget(app, window), `${app.connectionId}:${window.windowId}`),
          }))}
          style={styles.tileMenu}
          title={app.name}
          triggerStyle={styles.tileMenu}
        >
          <View style={styles.tileInner}>
            <TileBody busy={busy} label={app.name}>
              {icon}
            </TileBody>
          </View>
        </NativeMenu>
      </View>
    );
  const tapTarget = rowTarget(app, windows?.length === 1 ? windows[0] : undefined);
  return (
    <Tile
      accessibilityHint={props.open ? `Shows ${app.name}` : `Opens ${app.name} on this phone`}
      accessibilityLabel={label}
      busy={busy}
      columns={props.columns}
      disabled={props.disabled}
      label={app.name}
      onPress={() => props.onOpen(app, tapTarget, app.connectionId)}
    >
      {icon}
    </Tile>
  );
});

/** What typing finds: the site or search itself first, then open tabs, apps and recent sites. */
function Matches(props: {
  readonly hostClient: HostClient;
  readonly onChoose: (result: StartPageResult) => void;
  readonly opening: string | null;
  readonly profileId: string | null;
  readonly results: readonly StartPageResult[];
}): ReactNode {
  if (props.results.length === 0)
    return (
      <View style={styles.empty}>
        <AppText role="secondary" tone="muted">
          Nothing matches.
        </AppText>
      </View>
    );
  return (
    <Animated.View entering={appear} style={styles.section}>
      <SectionHead title="Matches" />
      <View style={styles.matches}>
        {props.results.map((result, index) => (
          <MatchRow
            first={index === 0}
            hostClient={props.hostClient}
            key={result.key}
            onChoose={props.onChoose}
            opening={props.opening === result.key}
            profileId={props.profileId}
            result={result}
          />
        ))}
      </View>
    </Animated.View>
  );
}

const matchGlyph: Record<StartPageResult["kind"], SFSymbolName> = {
  address: "globe",
  app: "square.grid.2x2",
  phone: "smartphone",
  recent: "clock",
  search: "magnifyingglass",
  tab: "rectangle.on.rectangle",
};

function MatchRow(props: {
  readonly first: boolean;
  readonly hostClient: HostClient;
  readonly onChoose: (result: StartPageResult) => void;
  readonly opening: boolean;
  readonly profileId: string | null;
  readonly result: StartPageResult;
}): ReactNode {
  const { hostClient, result } = props;
  const disabled = !result.available || result.notReady !== undefined;
  const app = result.app;
  const mark =
    result.place !== undefined ? (
      <PlaceMark hostClient={hostClient} icon={result.place.icon} size={20} />
    ) : app !== undefined && app.target.kind === "app" ? (
      <MacAppIcon
        app={app.target.app}
        hostClient={hostClient}
        machineId={app.machineId}
        size={26}
      />
    ) : (
      <Symbol name={matchGlyph[result.kind]} size={16} tint={color.textSoft} />
    );
  return (
    <Pressable
      accessibilityLabel={[result.title, result.detail, result.label]
        .filter((part) => part !== null && part !== "")
        .join(", ")}
      accessibilityRole="button"
      accessibilityState={{ busy: props.opening, disabled }}
      disabled={disabled}
      onPress={() => props.onChoose(result)}
      style={({ pressed }) => [
        styles.match,
        !props.first && styles.matchSeparated,
        pressed && styles.matchPressed,
      ]}
    >
      <View style={[styles.matchMark, disabled && styles.dimmed]}>{mark}</View>
      <View style={styles.words}>
        <AppText numberOfLines={1} role="secondaryMedium" tone={disabled ? "muted" : "default"}>
          {result.title}
        </AppText>
        {result.detail === null ? null : (
          <AppText numberOfLines={1} role="caption" tone="muted">
            {result.detail}
          </AppText>
        )}
      </View>
      {props.opening ? (
        <ActivityIndicator color={color.muted} />
      ) : (
        <AppText
          maxFontSizeMultiplier={controlFontScaleLimit}
          numberOfLines={1}
          role="caption"
          style={styles.matchTag}
          tone={disabled ? "muted" : "ember"}
        >
          {result.label}
        </AppText>
      )}
    </Pressable>
  );
}

/**
 * What a tile opens with a tap: a phone, a Mac app's only window when the Mac
 * has handed over its handle, or otherwise the app, for the Host to bind.
 */
function rowTarget(app: ApprovedComputerApp, window: OwnerWindowInfo | undefined): TabTarget {
  const computerId = DeviceIdSchema.parse(app.machineId);
  if (app.target.kind === "phone") return { computerId, kind: "phone" };
  return window
    ? { computerId, kind: "window", windowId: window.windowId }
    : { bundleId: app.target.app.bundleId, computerId, kind: "window" };
}

/** A phone's, or a Mac app's, key among the tabs already in the list. */
function openKey(app: ApprovedComputerApp): string {
  return app.target.kind === "phone"
    ? `phone:${app.machineId}`
    : `window:${app.machineId}:${app.target.app.bundleId.toLowerCase()}`;
}

/** The phones and Mac apps that already have a tab, as `openKey`s; redrawn only when that set changes. */
function useOpenTabKeys(model: TabStore): ReadonlySet<string> {
  const read = useCallback(() => {
    const keys: string[] = [];
    for (const tab of model.rows.values()) {
      if (tab.kind === "phone") keys.push(`phone:${tab.computer.computerId}`);
      if (tab.kind === "window" && tab.bundleId !== undefined)
        keys.push(`window:${tab.computer.computerId}:${tab.bundleId.toLowerCase()}`);
    }
    return keys.sort().join("\n");
  }, [model]);
  const subscribe = useCallback(
    (listener: () => void) => model.subscribeStructure(listener),
    [model],
  );
  const joined = useSyncExternalStore(subscribe, read, read);
  return useMemo(() => new Set(joined.split("\n")), [joined]);
}

function noop(): void {}

/** An app icon's side, as macOS draws its squircle. */
const iconSide = 52;

const styles = StyleSheet.create({
  awayDot: { backgroundColor: color.mutedDim, borderRadius: 3, height: 6, width: 6 },
  awayLine: {
    alignItems: "center",
    backgroundColor: color.surface,
    borderColor: color.line,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    gap: space[8],
    marginTop: space[12],
    paddingHorizontal: space[12],
    paddingVertical: space[8],
  },
  badgeText: { color: color.text, fontSize: 10, fontWeight: "700", lineHeight: 13 },
  cancel: { justifyContent: "center", minHeight: touchTarget },
  centred: { textAlign: "center" },
  chip: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[6],
    height: 30,
    paddingLeft: space[4],
    paddingRight: space[10],
  },
  chipMenu: { alignSelf: "flex-start", marginLeft: space[4] },
  chipName: { fontWeight: "600" },
  devicePill: {
    backgroundColor: color.surface,
    borderColor: color.line,
    borderRadius: radius.full,
    borderWidth: 1,
    height: 28,
    justifyContent: "center",
    paddingHorizontal: space[12],
  },
  devicePillOn: { backgroundColor: color.surfacePressed, borderColor: color.lineHover },
  devicePills: { gap: space[6], paddingBottom: space[12] },
  dimmed: { opacity: 0.45 },
  disc: { alignItems: "center", borderRadius: 11, height: 22, justifyContent: "center", width: 22 },
  discText: { color: color.inkOnEmber, fontSize: 11, fontWeight: "700", lineHeight: 14 },
  empty: { alignItems: "center", paddingHorizontal: space[16], paddingVertical: space[32] },
  favicon: { borderRadius: radius.xs, height: 28, width: 28 },
  faviconOverlay: { position: "absolute" },
  flex: { flex: 1, minWidth: 0 },
  foot: {
    bottom: 0,
    gap: space[8],
    left: 0,
    paddingBottom: space[12],
    paddingHorizontal: space[12],
    paddingTop: space[8],
    position: "absolute",
    right: 0,
  },
  footLine: { paddingHorizontal: space[4] },
  guestDisc: { backgroundColor: color.surfaceRaised },
  match: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[12],
    minHeight: touchTarget + space[8],
    paddingHorizontal: space[12],
    paddingVertical: space[8],
  },
  matchMark: {
    alignItems: "center",
    backgroundColor: color.surfaceRaised,
    borderRadius: radius.sm,
    height: 32,
    justifyContent: "center",
    overflow: "hidden",
    width: 32,
  },
  matchPressed: { backgroundColor: color.surfacePressed },
  matchSeparated: { borderColor: color.line, borderTopWidth: StyleSheet.hairlineWidth },
  matchTag: { flexShrink: 0, maxWidth: "40%" },
  matches: {
    backgroundColor: color.surface,
    borderColor: color.line,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  more: {
    backgroundColor: color.surface,
    borderColor: color.lineHover,
    borderStyle: "dashed",
    borderWidth: 1,
  },
  omniInput: { ...type.body, color: color.text, flex: 1, minWidth: 0, paddingVertical: 0 },
  omnibox: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[10],
    height: 50,
    paddingHorizontal: space[16],
  },
  openDot: {
    backgroundColor: color.green,
    borderColor: color.surfaceElevated,
    borderRadius: 6,
    borderWidth: 2,
    height: 12,
    position: "absolute",
    right: -2,
    top: -2,
    width: 12,
  },
  page: { gap: space[24], paddingHorizontal: sheetEdge, paddingTop: space[8] },
  phone: { backgroundColor: color.surfaceRaised },
  pressed: { opacity: 0.72, transform: [{ scale: 0.96 }] },
  section: { gap: space[2] },
  sectionHead: {
    alignItems: "center",
    flexDirection: "row",
    marginBottom: space[8],
    paddingHorizontal: space[2],
  },
  sectionTitle: { fontWeight: "600" },
  sheet: { backgroundColor: color.surfaceElevated, flex: 1 },
  // A macOS icon's squircle, for what has no icon of its own.
  squircle: {
    alignItems: "center",
    backgroundColor: color.surfaceRaised,
    borderColor: color.line,
    borderRadius: Math.round(iconSide * 0.225),
    borderWidth: StyleSheet.hairlineWidth,
    height: iconSide,
    justifyContent: "center",
    overflow: "hidden",
    width: iconSide,
  },
  tile: {
    alignItems: "center",
    gap: space[6],
    minHeight: touchTarget,
    paddingHorizontal: space[4],
    paddingVertical: space[4],
  },
  tileBusy: {
    alignItems: "center",
    backgroundColor: color.scrimMedia,
    borderRadius: Math.round(iconSide * 0.225),
    bottom: 0,
    justifyContent: "center",
    left: 0,
    position: "absolute",
    right: 0,
    top: 0,
  },
  tileCell: { alignItems: "center" },
  tileInner: {
    alignItems: "center",
    gap: space[6],
    minHeight: touchTarget,
    paddingHorizontal: space[4],
    paddingVertical: space[4],
    width: "100%",
  },
  tileLabel: { maxWidth: "100%", textAlign: "center" },
  tileMenu: { alignItems: "center", width: "100%" },
  tiles: { columnGap: 0, flexDirection: "row", flexWrap: "wrap", rowGap: space[12] },
  top: {
    alignItems: "center",
    flexDirection: "row",
    justifyContent: "space-between",
    paddingHorizontal: space[20],
  },
  windowBadge: {
    alignItems: "center",
    backgroundColor: color.surfacePressed,
    borderColor: color.surfaceElevated,
    borderRadius: radius.full,
    borderWidth: 1.5,
    height: 18,
    justifyContent: "center",
    minWidth: 18,
    paddingHorizontal: space[4],
    position: "absolute",
    right: -4,
    top: -4,
  },
  words: { flex: 1, gap: space[2], minWidth: 0 },
});
