import { compatibilityDate } from "@opensteer/plugin-host/protocol";
import { describe, expect, it } from "vitest";
import { capnpText, hostConfig, hostSecretVariables } from "./host-config.js";

const input = {
  objects: "/data/plugins/host/objects",
  builds: "/data/plugins/host/builds",
  homePort: 41234,
  selfOrigin: "https://home.example.com",
  npmRegistry: "",
};

describe("hostConfig", () => {
  it("writes the exact configuration for a known input", () => {
    expect(compatibilityDate).toBe("2026-07-30");
    expect(hostConfig(input)).toBe(`using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "main", worker = .host),
    (name = "store", disk = (path = "/data/plugins/host/objects", writable = true)),
    (name = "builds", disk = (path = "/data/plugins/host/builds", writable = false)),
    (name = "home", external = (address = "127.0.0.1:41234", http = ())),
    (name = "internet", network = (allow = ["public"], tlsOptions = (trustBrowserCas = true)))
  ],
  sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "main")]
);

const host :Workerd.Worker = (
  modules = [
    (name = "host.js", esModule = embed "/host.js"),
    (name = "esbuild.wasm", wasm = embed "/esbuild.wasm"),
    (name = "vendor.json", text = embed "/vendor.json")
  ],
  compatibilityDate = "2026-07-30",
  compatibilityFlags = ["nodejs_compat", "enable_request_signal"],
  durableObjectNamespaces = [
    (className = "PluginHost", uniqueKey = "opensteer-plugin-host", enableSql = true)
  ],
  durableObjectStorage = (localDisk = "store"),
  bindings = [
    (name = "PLUGINS", durableObjectNamespace = "PluginHost"),
    (name = "LOADER", workerLoader = ()),
    (name = "BUILDS", service = "builds"),
    (name = "HOME", service = "home"),
    (name = "PUBLIC_FETCH", service = "internet"),
    (name = "HOST_TOKEN", fromEnvironment = "OPENSTEER_PLUGIN_HOST_TOKEN"),
    (name = "HOME_TOKEN", fromEnvironment = "OPENSTEER_PLUGIN_HOST_HOME_TOKEN"),
    (name = "CREDENTIAL_SECRET", fromEnvironment = "OPENSTEER_PLUGIN_HOST_CREDENTIAL_SECRET"),
    (name = "SELF_ORIGIN", text = "https://home.example.com"),
    (name = "NPM_REGISTRY", text = "")
  ]
);
`);
  });

  it("binds every secret from the environment and writes none", () => {
    const text = hostConfig(input);
    for (const [binding, variable] of Object.entries(hostSecretVariables)) {
      expect(text).toContain(`(name = "${binding}", fromEnvironment = "${variable}")`);
      expect(text).not.toMatch(new RegExp(`name = "${binding}", text`, "u"));
    }
  });

  it("keeps a quote or backslash in a path inside its literal", () => {
    const text = hostConfig({
      ...input,
      objects: String.raw`C:\Users\a"b\objects`,
      selfOrigin: 'https://x"), (name = "EVIL", text = "1',
    });
    expect(text).toContain(String.raw`(path = "C:\\Users\\a\"b\\objects", writable = true)`);
    expect(text).toContain(String.raw`text = "https://x\"), (name = \"EVIL\", text = \"1"`);
    // The injected binding is text inside one literal, not a binding of its own.
    expect(text.match(/\(name = "EVIL"/gu)).toBeNull();
  });

  it("refuses control characters, which capnp could not carry", () => {
    for (const value of ["a\nb", "a\u0000b", "a\u007fb", "a\tb"])
      expect(() => capnpText(value)).toThrow(/control characters/u);
    expect(() => hostConfig({ ...input, builds: "/data\n) ,(name=x" })).toThrow(
      /control characters/u,
    );
  });

  it("refuses an invalid capability server port", () => {
    for (const homePort of [0, -1, 65_536, 1.5, Number.NaN])
      expect(() => hostConfig({ ...input, homePort })).toThrow(/valid port/u);
  });
});
