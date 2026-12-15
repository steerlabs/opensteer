import { opensteerMobileApplicationId } from "@opensteer/core";
import * as Updates from "expo-updates";
import { useEffect, useLayoutEffect } from "react";
import { Linking, Platform } from "react-native";

export type UpdateResult = "reloading" | "store" | "download-page" | "failed";
type Download = { readonly id: string | undefined } | null;

const hour = 60 * 60 * 1000;
/** A phone its main computer refuses looks for a compatible bundle this often while open. */
const blockedRecheckMs = 5 * 60 * 1000;
/** How often an open gate asks whether that check is due. */
const blockedPollMs = 60 * 1000;
const startupWaitMs = 30_000;
let lastCheck = -Infinity;
let current: Updates.UseUpdatesReturnType | undefined;
let checking: Promise<Download> | null = null;
let startup: PromiseWithResolvers<void> | null = null;
let reloading: Promise<void> | null = null;
let updating: Promise<UpdateResult> | null = null;
const attempted = new Set<string>();

// Both submit profiles use the same App Store Connect listing (eas.json).
const appStoreId = "6790934479";

async function openStore(): Promise<UpdateResult> {
  const android = Platform.OS === "android";
  const native = android
    ? `market://details?id=${opensteerMobileApplicationId}`
    : Updates.channel === "beta"
      ? "itms-beta://"
      : `itms-apps://apps.apple.com/app/id${appStoreId}`;
  const web = android
    ? `https://play.google.com/store/apps/details?id=${opensteerMobileApplicationId}`
    : `https://apps.apple.com/app/id${appStoreId}`;
  // iOS can reject a query for an undeclared scheme even when openURL works.
  const canOpen = await Linking.canOpenURL(native).catch(() => true);
  for (const url of [canOpen ? native : null, web, "https://opensteer.com/download"]) {
    if (!url) continue;
    try {
      await Linking.openURL(url);
      return url === native || url === web ? "store" : "download-page";
    } catch {
      // Try the next handler.
    }
  }
  return "failed";
}

function nativeCheckRunning(): boolean {
  return Boolean(
    current?.isStartupProcedureRunning || current?.isChecking || current?.isDownloading,
  );
}

/** One check and download shared by foreground checks and the person's own tap. */
async function download(): Promise<Download> {
  lastCheck = Date.now();
  if (nativeCheckRunning()) {
    // ON_LOAD normally does both steps. A tap can join it, including the
    // interval between its check and download, and retry an unfinished fetch.
    startup = Promise.withResolvers<void>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settled = await Promise.race([
      startup.promise.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), startupWaitMs);
      }),
    ]);
    clearTimeout(timer);
    if (settled) {
      if (current?.isUpdatePending) return pending();
      if (current?.checkError) throw current.checkError;
      if (!current?.availableUpdate?.updateId) return null;
    } else {
      // Expo never said its startup check ended: check here instead of waiting on it.
      startup = null;
      if (!(await Updates.checkForUpdateAsync()).isAvailable) return null;
    }
  } else if (!(await Updates.checkForUpdateAsync()).isAvailable) return null;
  const fetched = await Updates.fetchUpdateAsync();
  return fetched.isNew ? { id: fetched.manifest?.id } : null;
}

function pending(): Download {
  return current?.isUpdatePending ? { id: current.downloadedUpdate?.updateId } : null;
}

function ensureDownloaded(): Promise<Download> {
  const ready = pending();
  if (ready) return Promise.resolve(ready);
  checking ??= download().finally(() => {
    checking = null;
  });
  return checking;
}

/**
 * A compatible bundle waits for the next launch unless the phone is blocked. A blocked phone
 * looks more often, and the gate reloads into what it finds.
 */
export async function checkInBackground(blocked = false): Promise<void> {
  if (!Updates.isEnabled || current?.isUpdatePending) return;
  const last = Math.max(
    lastCheck,
    current?.lastCheckForUpdateTimeSinceRestart?.getTime() ?? -Infinity,
  );
  if (Date.now() - last < (blocked ? blockedRecheckMs : hour)) return;
  if (nativeCheckRunning()) {
    lastCheck = Date.now();
    return;
  }
  await ensureDownloaded().catch(() => undefined);
}

function reload(id: string | undefined): Promise<void> {
  if (id) attempted.add(id);
  reloading ??= Updates.reloadAsync().finally(() => {
    reloading = null;
  });
  return reloading;
}

async function runUpdate(): Promise<UpdateResult> {
  const ready = Updates.isEnabled ? await ensureDownloaded() : null;
  if (!ready) return openStore();
  await reload(ready.id);
  return "reloading";
}

/** Explicit updates bypass the hourly limit and can retry a failed automatic reload. */
export function updateNow(): Promise<UpdateResult> {
  updating ??= runUpdate()
    .catch(() => "failed" as const)
    .finally(() => {
      updating = null;
    });
  return updating;
}

/** The gate observes pending IDs even when a download completes after it appeared. */
export default function AppUpdates({
  blocked,
  foreground,
}: {
  readonly blocked: boolean;
  readonly foreground: boolean;
}): null {
  const state = Updates.useUpdates();
  useLayoutEffect(() => {
    current = state;
    if (startup && (state.isUpdatePending || !nativeCheckRunning())) {
      startup.resolve();
      startup = null;
    }
  }, [state]);
  useEffect(() => {
    if (!foreground) return;
    void checkInBackground(blocked);
    if (!blocked) return;
    // Someone can sit at the gate: keep looking until it closes or the app leaves the screen.
    const timer = setInterval(() => void checkInBackground(true), blockedPollMs);
    return () => clearInterval(timer);
  }, [foreground, blocked]);

  const id = state.isUpdatePending ? state.downloadedUpdate?.updateId : undefined;
  useEffect(() => {
    if (!Updates.isEnabled || !foreground || !blocked || !id || attempted.has(id) || updating)
      return;
    void reload(id).catch(() => undefined);
  }, [blocked, foreground, id]);
  return null;
}
