import {
  mockCloudComputerScenes,
  mockConnectedAgentScenes,
  mockPluginScenarios,
  mockSubagentScenes,
  type MockCloudComputerScene,
  type MockConnectedAgentScene,
  type MockPluginScenario,
  type MockSubagentScene,
} from "@opensteer/client/mock-scenes";
import { bareServiceOrigin } from "@opensteer/core";
import { z } from "zod";

/**
 * Mock mode's phone: `first-run` has no Opensteer at all, `new` is not yet
 * set up, `elsewhere` is set up with another Opensteer, and `removed` is
 * removed by its Host a moment after opening.
 */
const mockPhoneScenes = [
  "offline-saved",
  "offline-empty",
  "away",
  "needs-update",
  "no-browser",
  "first-run",
  "new",
  "elsewhere",
  "removed",
] as const;

const MobileEnvironmentSchema = z.object({
  EXPO_PUBLIC_OPENSTEER_PORTAL_ORIGIN: z.string().min(1).max(2_048).optional(),
  EXPO_PUBLIC_OPENSTEER_ACCOUNT_ORIGIN: z.string().min(1).max(2_048).optional(),
  EXPO_PUBLIC_OPENSTEER_BUILD_PROFILE: z.enum(["development", "preview", "production"]).optional(),
  EXPO_PUBLIC_OPENSTEER_MOCK: z.enum(["0", "1"]).optional(),
  EXPO_PUBLIC_OPENSTEER_MOCK_PHONE: z.enum(mockPhoneScenes).optional(),
  EXPO_PUBLIC_OPENSTEER_MOCK_SUBAGENTS: z.enum(mockSubagentScenes).optional(),
  EXPO_PUBLIC_OPENSTEER_MOCK_PLUGINS: z.enum(mockPluginScenarios).optional(),
  EXPO_PUBLIC_OPENSTEER_MOCK_AGENTS: z.enum(mockConnectedAgentScenes).optional(),
  EXPO_PUBLIC_OPENSTEER_MOCK_CLOUD: z.enum(mockCloudComputerScenes).optional(),
  EXPO_PUBLIC_OPENSTEER_MOCK_PHONE_LAYOUT: z.enum(["elsewhere"]).optional(),
});

export interface MobileConfiguration {
  readonly portalOrigin: string | null;
  /**
   * The Opensteer Account service this build signs in to, or null when it was
   * built without one. Null is a real state, not a missing value: a source
   * build has no Account, and the OAuth manager says so rather than offering a
   * sign-in that cannot complete.
   */
  readonly accountOrigin: string | null;
  /** The development entry that replaces the Host with an in-memory one. */
  readonly mock: boolean;
  /** What becomes of this phone in mock mode once it is added; null for the ordinary phone. */
  readonly mockPhone: (typeof mockPhoneScenes)[number] | null;
  /** One subagent scene of the design, as the web's `?mock-subagents=` seeds it; null for none. */
  readonly mockSubagents: MockSubagentScene | null;
  /** The plugin side's state, as the web's `?mock-plugins=` picks it; null for the ordinary one. */
  readonly mockPlugins: MockPluginScenario | null;
  /** Connected agents in each state and a waiting consent, as the web's `?mock-agents`. */
  readonly mockAgents: MockConnectedAgentScene | null;
  /** The mock Account's Cloud Computer, as the web's `?mock-cloud=`; none by default. */
  readonly mockCloud: MockCloudComputerScene | null;
  /**
   * The Homes' phone interface: `elsewhere` is the sample one, a sidebar drawn from a "Threads
   * from elsewhere" plugin's tree, its rows opening the interface's own thread screen and its
   * menus and form calling the plugin's tools; null for the standard interface.
   */
  readonly mockPhoneLayout: "elsewhere" | null;
  /**
   * Why this build must not start, or null. It is a state rather than a throw
   * because the answer belongs on screen in a sentence: a build that was asked
   * for something it may not do says so and stops, which is the difference
   * between a refusal and a crash.
   */
  readonly refusal: string | null;
}

/**
 * What this build is allowed to do, as the bundler can prove it.
 *
 * `development` is Metro's `__DEV__`, which is a literal in the bundle: true in
 * a development bundle and false in every bundle `expo export` or a Release
 * native build produces.
 */
export interface MobileBuild {
  readonly development: boolean;
}

/**
 * Everything this build was configured with, read once.
 *
 * Only `EXPO_PUBLIC_*` values exist on a phone, and nothing secret can be kept
 * here. The caller must hand this function an object it built by naming each
 * variable as its own `process.env.EXPO_PUBLIC_…` member: that member
 * expression is what Metro replaces with a literal at bundle time. Passing
 * `process.env` itself compiles, and works in development because the dev
 * server populates that object at runtime — and then silently reads nothing at
 * all in a release build, where there is no runtime environment to read.
 *
 * Mock mode is the one setting that is not the caller's to choose alone. It
 * replaces authentication, the Host and notification registration with
 * simulations, so a distribution build that ran it would be a fake product
 * wearing the real one's name. It is permitted only where the bundle itself
 * proves the build was made to be developed against: `__DEV__`, or a build
 * profile the build command declared. Both are bundle-time literals; neither
 * can be turned on after the fact on a phone.
 */
export function readMobileConfiguration(
  environment: Readonly<Record<string, string | undefined>>,
  build: MobileBuild,
): MobileConfiguration {
  const parsed = MobileEnvironmentSchema.parse(environment);
  const accountOrigin = parsed.EXPO_PUBLIC_OPENSTEER_ACCOUNT_ORIGIN;
  const profile = parsed.EXPO_PUBLIC_OPENSTEER_BUILD_PROFILE;
  const mockRequested = parsed.EXPO_PUBLIC_OPENSTEER_MOCK === "1";
  const mockAllowed = build.development || profile === "development" || profile === "preview";
  const mockEnabled = mockRequested && mockAllowed;
  return {
    portalOrigin:
      parsed.EXPO_PUBLIC_OPENSTEER_PORTAL_ORIGIN === undefined
        ? null
        : bareServiceOrigin(parsed.EXPO_PUBLIC_OPENSTEER_PORTAL_ORIGIN, "Opensteer portal origin"),
    // Mock mode simulates who is signed in, so an Account service named beside it (`pnpm ios` names
    // the real one) would only stop it at a sign-in it cannot finish.
    accountOrigin:
      accountOrigin === undefined || mockEnabled
        ? null
        : bareServiceOrigin(accountOrigin, "Opensteer Account origin"),
    mock: mockEnabled,
    mockPhone: mockEnabled ? (parsed.EXPO_PUBLIC_OPENSTEER_MOCK_PHONE ?? null) : null,
    mockSubagents: mockEnabled ? (parsed.EXPO_PUBLIC_OPENSTEER_MOCK_SUBAGENTS ?? null) : null,
    mockPlugins: mockEnabled ? (parsed.EXPO_PUBLIC_OPENSTEER_MOCK_PLUGINS ?? null) : null,
    mockAgents: mockEnabled ? (parsed.EXPO_PUBLIC_OPENSTEER_MOCK_AGENTS ?? null) : null,
    mockCloud: mockEnabled ? (parsed.EXPO_PUBLIC_OPENSTEER_MOCK_CLOUD ?? null) : null,
    mockPhoneLayout: mockEnabled ? (parsed.EXPO_PUBLIC_OPENSTEER_MOCK_PHONE_LAYOUT ?? null) : null,
    refusal:
      mockRequested && !mockAllowed
        ? "This build was made with Opensteer's mock mode turned on, which only development and preview builds may run. Install a build made without it."
        : null,
  };
}
