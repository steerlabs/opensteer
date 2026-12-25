import { createId } from "@opensteer/core";
import {
  agentConnectionDeepLink,
  companyJoinPath,
  parseAgentConnectionDeepLink,
  parseCompanyDeepLink,
} from "@opensteer/protocol";
import { desktopExternalUrlAllowed } from "@opensteer/protocol/desktop";
import { describe, expect, it, vi } from "vitest";
import { appRouteScript } from "./app-route.js";
import { HeldLink } from "./held-link.js";

const target = { deploymentId: createId("deployment"), requestId: "r".repeat(43) };
const scheme = "com.opensteer.opensteer";
const agentLinks = (now?: () => number) =>
  new HeldLink((url) => parseAgentConnectionDeepLink(url, scheme), now);
describe("MCP consent navigation", () => {
  it("queues only a request target until the signed-in desktop surface is ready", () => {
    const links = agentLinks();
    expect(links.accept(agentConnectionDeepLink(scheme, target))).toBe(true);
    const consume = vi.fn();
    const stop = links.attach(consume);
    expect(consume).toHaveBeenCalledExactlyOnceWith(target);
    stop();
    links.clear(({ requestId }) => requestId === target.requestId);
    expect(links.pending).toBe(false);
    links.accept(agentConnectionDeepLink(scheme, target));
    expect(consume).toHaveBeenCalledTimes(1);
  });
  it("refuses foreign schemes, repeated fields, Host URLs and credential-bearing links", () => {
    const links = agentLinks();
    const good = agentConnectionDeepLink(scheme, target);
    for (const value of [
      agentConnectionDeepLink("com.steerlabs.opensteer.beta", target),
      good + "&requestId=" + target.requestId,
      good + "&url=https://evil.example",
      good + "#credential",
      good.replace(":/", "://evil.example/"),
    ])
      expect(links.accept(value)).toBe(false);
    expect(links.pending).toBe(false);
  });
  it("does not retain a navigation target past consent expiry", () => {
    let now = 0;
    const links = agentLinks(() => now);
    links.accept(agentConnectionDeepLink(scheme, target));
    now = 10 * 60_000 + 1;
    const consume = vi.fn();
    links.attach(consume);
    expect(consume).not.toHaveBeenCalled();
    expect(links.pending).toBe(false);
  });
  it("opens only the request-bound MCP finish path on loopback", () => {
    const finish = `http://127.0.0.1:4310/oauth/mcp/complete?request=${target.requestId}`;
    expect(desktopExternalUrlAllowed(finish)).toBe(true);
    for (const value of [
      finish + "&url=https://evil.example",
      finish + "#extra",
      finish.replace("127.0.0.1", "private.example"),
      finish.replace("complete", "token"),
      finish.replace(target.requestId, "short"),
    ])
      expect(desktopExternalUrlAllowed(value)).toBe(false);
  });
});

describe("the link that opens a company's page", () => {
  const server = "https://opensteer.acme.com";
  /** As the company's server makes it for its page "Join with a computer". */
  const companyLink = (applicationId: string, address: string) =>
    `${applicationId}:/company?${new URLSearchParams({ server: address })}`;
  const companyLinks = () => new HeldLink((url) => parseCompanyDeepLink(url, scheme));

  it("has one form, which the company's server makes too", () => {
    const encoded = "https%3A%2F%2Fopensteer.acme.com";
    expect(parseCompanyDeepLink(`${scheme}:/company?server=${encoded}`, scheme)).toBe(server);
    expect(companyJoinPath(server)).toBe(`/settings/company?server=${encoded}`);
  });

  it("opens the same page when a later server says more in it", () => {
    const later = `${companyLink(scheme, server)}&person=ann%40acme.com&join=now`;
    expect(parseCompanyDeepLink(later, scheme)).toBe(server);
  });

  it("is held until the window can take it, and only opens the page", () => {
    const links = companyLinks();
    expect(links.accept(companyLink(scheme, server))).toBe(true);
    expect(links.pending).toBe(true);
    const scripts: string[] = [];
    const attach = () =>
      links.attach((named) => {
        links.clear();
        scripts.push(appRouteScript(companyJoinPath(named)));
      });
    attach()();
    // The page loads again: it was opened once.
    attach();
    expect(scripts).toEqual([
      'history.pushState(null, "", "/settings/company?server=https%3A%2F%2Fopensteer.acme.com"); dispatchEvent(new PopStateEvent("popstate"));',
    ]);
    expect(links.pending).toBe(false);
    // Loopback, as the Home takes it, for a company's server on this computer.
    expect(links.accept(companyLink(scheme, "http://127.0.0.1:4400"))).toBe(true);
  });

  it("opens nothing for anything but one bare origin", () => {
    const links = companyLinks();
    const good = companyLink(scheme, server);
    for (const value of [
      companyLink("com.opensteer.other", server),
      `${good}&server=https%3A%2F%2Fevil.example`,
      `${good}#join`,
      good.replace(":/", "://evil.example/"),
      good.replace("/company", "/company/join"),
      `${scheme}:/company`,
      ...[
        "",
        "opensteer.acme.com",
        "http://opensteer.acme.com",
        "https://opensteer.acme.com/",
        "https://opensteer.acme.com/join",
        "https://opensteer.acme.com@evil.example",
        "https://opensteer.acme.com?x=1",
        "HTTPS://OPENSTEER.ACME.COM",
        "javascript:alert(1)",
        "file:///etc/passwd",
      ].map((address) => companyLink(scheme, address)),
    ])
      expect(links.accept(value), value).toBe(false);
    expect(links.pending).toBe(false);
  });
});
