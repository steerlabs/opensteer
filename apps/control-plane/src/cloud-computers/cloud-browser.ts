export type BrowserExit =
  { kind: "proxy"; endpointId: string; country: string } | { kind: "device"; deviceId: string };
type Login = { proxy: string; username: string; password: string };
export type ControllerRequest = {
  path:
    | "/device"
    | "/device/remove"
    | "/device/beat"
    | "/exit/read"
    | "/exit"
    | "/first"
    | "/open"
    | "/agent"
    | "/end"
    | "/close";
  body: {
    browser?: string;
    device?: string;
    owner?: string;
    publicKey?: string;
    allocation?: string;
    who?: string;
    agentWho?: string;
    order?: string;
    login?: Login;
    exit?: BrowserExit;
    applyNow?: true;
    ifVersion?: number;
    watch?: true;
    tab?: string;
  };
};
export type BrowserControllerPort = (
  request: ControllerRequest,
  signal?: AbortSignal,
) => Promise<unknown>;
