import { networkEnvironmentNames } from "@opensteer/shared/safeMessage";

const loopback = "127.0.0.1";
const bypassNames = ["NO_PROXY", "no_proxy"] as const;
const proxyNames = networkEnvironmentNames.filter(
  (name) => /_proxy$/iu.test(name) && !bypassNames.some((bypass) => bypass === name),
);

/**
 * The environment of an engine Opensteer starts on a worker. The worker's
 * loopback carries the Run's own services, the relay that holds its sign-in
 * among them, and an engine given a proxy sends even loopback requests to it
 * unless told otherwise. Checking an engine builds its environment here too,
 * so a Run is never placed on the strength of a route it does not have.
 */
export function workerRunEnvironment(
  environment: Readonly<Record<string, string>>,
): Record<string, string> {
  if (!proxyNames.some((name) => environment[name])) return { ...environment };
  const bypass = new Set(
    bypassNames.flatMap((name) => (environment[name] ?? "").split(/[\s,]+/u)).filter(Boolean),
  );
  if (!bypass.has("*")) bypass.add(loopback);
  const value = [...bypass].join(",");
  // Engines read either spelling, and some only one.
  return { ...environment, NO_PROXY: value, no_proxy: value };
}

/**
 * What an engine being checked gets instead of the person's: a home of its
 * own, and every other host refused by `proxy`. Their own proxy bypass would
 * lead past it, so it is dropped. An engine's system-wide policy files (under
 * `/etc`, for example) are found by fixed paths and apply all the same, as
 * they do to a Run on this computer.
 */
export function examinedEngineVariables(home: string, proxy: string): Record<string, string> {
  const own = (name: string) => `${home}/${name}`;
  return {
    HOME: home,
    USERPROFILE: home,
    TMPDIR: own("tmp"),
    TMP: own("tmp"),
    TEMP: own("tmp"),
    XDG_CACHE_HOME: own("cache"),
    XDG_CONFIG_HOME: own("config"),
    XDG_DATA_HOME: own("data"),
    XDG_STATE_HOME: own("state"),
    ...Object.fromEntries(proxyNames.map((name) => [name, proxy])),
    NO_PROXY: "",
    no_proxy: "",
  };
}
