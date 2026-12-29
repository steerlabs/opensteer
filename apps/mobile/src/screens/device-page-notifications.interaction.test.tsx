// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostClient } from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import { MemoryPrivateFilesystem } from "@opensteer/client/test-support";
import { MobileNotifications } from "../notifications/mobile-notifications.js";
import { PushRegistration, type PushPermissionState } from "../notifications/push-registration.js";
import { MobileNotificationsProvider } from "../ui/notifications-context.js";
import type { NativeSettingsPageProps } from "./native-settings-page.types.js";

const state = vi.hoisted(() => ({
  alexIphone: "rnr_55555555-5555-4555-8555-555555555555",
  host: null as HostClient | null,
  page: null as NativeSettingsPageProps | null,
}));

vi.mock("react-native", () => ({
  Alert: { alert: () => undefined },
  Linking: { openSettings: async () => undefined },
  Platform: { OS: "android" },
  StyleSheet: { create: <T,>(styles: T) => styles },
  View: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock("@react-navigation/native", () => ({
  StackActions: { push: (name: string, params: object) => ({ name, params, type: "PUSH" }) },
  useNavigation: () => ({
    dispatch: () => undefined,
    goBack: () => undefined,
    isFocused: () => true,
    navigate: () => undefined,
    setOptions: () => undefined,
  }),
}));
vi.mock("./deployment-gate.js", () => ({
  useAttachedHost: () => state.host,
  DeploymentGate: () => null,
}));
vi.mock("../ui/mobile-client-context.js", () => {
  const snapshot = () => ({ rows: [{ deploymentId: "dep_fixture", name: "Alex's Mac" }] });
  return {
    useMobileClient: () => ({ signOut: async () => undefined }),
    useMobileSelector: (select: (value: unknown) => unknown) => select(snapshot()),
    useMobileState: snapshot,
  };
});
vi.mock("../computers/home-kind.js", () => ({
  selectHomeExposure: () => undefined,
  selectHomeKind: () => undefined,
  selectHomeDeploymentId: () => null,
  usePhoneHome: () => ({ kind: { kind: "mac", from: "exposure" }, computer: null }),
}));
vi.mock("../iphone-apps/context.js", () => ({
  useIphoneApps: () => ({}),
  useIphoneAppsState: () => ({
    snapshot: {
      connection: "online",
      enrollment: { state: "enrolled", runnerId: state.alexIphone, deploymentId: "dep_fixture" },
      issue: null,
      issueMessage: null,
      permissions: {},
    },
  }),
}));
vi.mock("../navigation-ref.js", () => ({ resetToDeployments: () => undefined }));
vi.mock("./open-task.js", () => ({ useOpenTask: () => ({}) }));
vi.mock("../computers/session-row.js", () => ({
  ComputerUseSessionRow: () => null,
  computerSessionOwnerTitle: (session: { threadTitle: string | null }) =>
    session.threadTitle ?? "Untitled thread",
  useComputerSessionOwners: () => null,
}));
vi.mock("./native-settings-page.js", () => ({
  NativeSettingsPage: (props: NativeSettingsPageProps) => {
    state.page = props;
    return null;
  },
}));

const { DevicePageScreen } = await import("./device-page.js");
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const accountSubject = "acct_0192f4a1-0000-4000-8000-000000000001";
const pushToken = "a".repeat(64);

afterEach(() => {
  state.page = null;
  state.host = null;
});

function createNotifications(options: {
  readonly accountConfigured?: boolean;
  readonly permission?: PushPermissionState;
  readonly registerError?: Error;
  readonly signedInSubject?: string | null;
}) {
  let permission: PushPermissionState = options.permission ?? { canAskAgain: true, granted: false };
  let seed = 1;
  const registry = {
    register: async () => {
      if (options.registerError) throw options.registerError;
      return { device: { installationId: "inst" } };
    },
    unregister: async () => ({ unregistered: true }),
  };
  const permissions = {
    current: async () => permission,
    request: async () => {
      if (permission.canAskAgain) permission = { canAskAgain: false, granted: true };
      return permission;
    },
  };
  const signedInSubject = async () =>
    options.signedInSubject === undefined ? accountSubject : options.signedInSubject;
  const tokens = {
    apsEnvironment: async () => "development" as const,
    current: async () => pushToken,
    subscribe: () => () => undefined,
  };
  const registration = new PushRegistration({
    accountConfigured: options.accountConfigured ?? true,
    filePath: "/private/notifications.json",
    permissions,
    platform: "ios",
    privateFiles: new MemoryPrivateFilesystem(),
    randomBytes: (size) => new Uint8Array(size).map(() => (seed = (seed * 31 + 7) % 251)),
    registry,
    signedInSubject,
    tokens,
  });
  const notifications = new MobileNotifications({
    port: {
      clearView: async () => undefined,
      onOpened: () => () => undefined,
      permissions,
      prepare: async () => undefined,
      presentWhen: () => undefined,
      registry,
      signedInSubject,
      tokens,
    },
    registration,
  });
  return { notifications, registration };
}

const here = () => state.page?.sections.find(({ key }) => key === "here");
const notificationsToggle = () => {
  const row = here()?.rows.find(({ key }) => key === "notifications");
  if (row?.kind !== "toggle") throw new Error("Notifications switch was not shown");
  return row;
};

async function open(
  options: Parameters<typeof createNotifications>[0],
  run: (registration: PushRegistration) => Promise<void>,
) {
  const host = new MockHostClient({ latencyMs: 0 });
  host.connection.start();
  await vi.waitFor(() => expect(host.connection.getSnapshot().phase).toBe("ready"), {
    timeout: 2000,
  });
  await vi.waitFor(() =>
    expect(host.getSnapshot().machines.some(({ id }) => id === state.alexIphone)).toBe(true),
  );
  const { notifications, registration } = createNotifications(options);
  await registration.start();
  state.host = host;
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () =>
      root.render(
        <MobileNotificationsProvider notifications={notifications}>
          <DevicePageScreen
            route={{ params: { deploymentId: "dep_fixture", machineId: state.alexIphone } }}
          />
        </MobileNotificationsProvider>,
      ),
    );
    await vi.waitFor(() => expect(here()).toBeDefined());
    await run(registration);
  } finally {
    act(() => root.unmount());
    registration.stop();
    host.dispose();
  }
}

describe("DevicePage notifications footer", () => {
  it("explains why notifications stay off when the account cannot be reached", async () => {
    await open({ registerError: new Error("Account offline") }, async () => {
      expect(here()?.footer).toBeUndefined();
      expect(notificationsToggle().value).toBe(false);

      await act(async () => notificationsToggle().onChange(true));

      await vi.waitFor(() =>
        expect(here()?.footer?.text).toBe("This phone could not register for notifications."),
      );
      expect(notificationsToggle().value).toBe(false);
    });
  });

  it("explains why notifications stay off when nobody is signed in", async () => {
    await open(
      { permission: { canAskAgain: true, granted: true }, signedInSubject: null },
      async () => {
        await act(async () => notificationsToggle().onChange(true));

        await vi.waitFor(() =>
          expect(here()?.footer?.text).toBe(
            "Sign in to your Opensteer account to receive notifications on this phone.",
          ),
        );
        expect(notificationsToggle().value).toBe(false);
      },
    );
  });

  it("keeps Settings wording on denial and stays silent without an account service", async () => {
    await open({ permission: { canAskAgain: false, granted: false } }, async () => {
      expect(here()?.footer?.text).toBe("Notifications are off in Settings. Allow in Settings.");
    });

    await open({ accountConfigured: false }, async (registration) => {
      await act(async () => {
        notificationsToggle().onChange(true);
        await registration.sync();
      });
      expect(here()?.footer).toBeUndefined();
      expect(notificationsToggle().value).toBe(false);
    });
  });
});
