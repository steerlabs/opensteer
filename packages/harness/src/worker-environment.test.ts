import { expect, it } from "vitest";
import { examinedEngineVariables, workerRunEnvironment } from "./worker-environment.js";

it("has an engine on a worker reach the Run's own loopback services past any proxy", () => {
  const bypass = (environment: Record<string, string>) => {
    const { NO_PROXY, no_proxy } = workerRunEnvironment(environment);
    expect(no_proxy).toBe(NO_PROXY);
    return NO_PROXY;
  };
  expect(bypass({ HTTPS_PROXY: "http://proxy:3128" })).toBe("127.0.0.1");
  // The computer's own exceptions stay, from whichever spelling it uses.
  expect(
    bypass({ http_proxy: "http://proxy:3128", NO_PROXY: "a.example, b.example", no_proxy: "c" }),
  ).toBe("a.example,b.example,c,127.0.0.1");
  expect(bypass({ ALL_PROXY: "socks5://proxy", no_proxy: "127.0.0.1" })).toBe("127.0.0.1");
  expect(bypass({ ALL_PROXY: "socks5://proxy", no_proxy: "*" })).toBe("*");
  // Nothing changes without a proxy.
  const plain = { PATH: "/usr/bin", NO_PROXY: "a.example" };
  expect(workerRunEnvironment(plain)).toEqual(plain);
});

it("gives an engine being checked a Run's environment, in its own home and with no other way out", () => {
  const proxy = "http://127.0.0.1:9";
  const environment = workerRunEnvironment({
    PATH: "/usr/bin",
    HOME: "/home/person",
    HTTPS_PROXY: "http://proxy:3128",
    no_proxy: "api.example",
    ...examinedEngineVariables("/check", proxy),
  });
  expect(environment).toMatchObject({
    PATH: "/usr/bin",
    HOME: "/check",
    HTTPS_PROXY: proxy,
    https_proxy: proxy,
    ALL_PROXY: proxy,
    NO_PROXY: "127.0.0.1",
    no_proxy: "127.0.0.1",
  });
  expect(JSON.stringify(environment)).not.toMatch(/person|3128|api\.example/u);
});
