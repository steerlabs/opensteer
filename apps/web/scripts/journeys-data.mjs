/**
 * Listed web journeys, kept in plain ESM so `node scripts/ci-check.ts` can verify
 * browser-journeys inventories without installing dependencies.
 */
export const webJourneys = [
  { name: "agent-cursors", seconds: 5 },
  { name: "browser-downloads", seconds: 12 },
  { name: "browser-navigation", seconds: 2 },
  { name: "browser-sleep", seconds: 65 },
  { name: "computer-windows", seconds: 2 },
  { name: "connected-agents-now", seconds: 14 },
  { name: "connection-consent-scroll", seconds: 8 },
  { name: "large-transcript", seconds: 5 },
  { name: "long-thread", seconds: 52 },
  { name: "model-picker", seconds: 9 },
  { name: "omnibox", seconds: 34 },
  { name: "sidebar-search", seconds: 20 },
  { name: "sidebar-split", seconds: 63 },
  { name: "start-page-computers", seconds: 5 },
  { name: "tab-activation", seconds: 2 },
  { name: "tab-drag", seconds: 89 },
  { name: "tab-groups", seconds: 4 },
  { name: "tab-profile-filter", seconds: 9 },
  { name: "tab-reopen", seconds: 2 },
  { name: "task-done", seconds: 5 },
  { name: "task-marks", seconds: 6 },
  { name: "transcript-links", seconds: 11 },
  { name: "transcript-presentation", seconds: 10 },
];
