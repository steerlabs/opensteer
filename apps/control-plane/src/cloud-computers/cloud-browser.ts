export type BrowserExit =
  { kind: "proxy"; endpointId: string; country: string } | { kind: "device"; deviceId: string };
