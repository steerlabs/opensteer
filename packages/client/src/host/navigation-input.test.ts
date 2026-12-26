import { describe, expect, it } from "vitest";
import {
  normalizeNavigationInput,
  parseNavigationInput,
  webSearchUrl,
} from "./navigation-input.js";

describe("parseNavigationInput", () => {
  it("handles empty and whitespace inputs", () => {
    expect(parseNavigationInput("")).toEqual({ kind: "empty" });
    expect(parseNavigationInput("   \t\n  ")).toEqual({ kind: "empty" });
    expect(normalizeNavigationInput("   ")).toBeNull();
  });

  it("parses explicit port 443 as normalized https:// URLs", () => {
    expect(parseNavigationInput("example.com:443")).toEqual({
      kind: "url",
      url: "https://example.com/",
    });
    expect(parseNavigationInput("example.com:443/docs?tab=1#top")).toEqual({
      kind: "url",
      url: "https://example.com/docs?tab=1#top",
    });
    expect(parseNavigationInput("printer.local:443/status")).toEqual({
      kind: "url",
      url: "https://printer.local/status",
    });
    expect(parseNavigationInput("[::1]:443")).toEqual({
      kind: "url",
      url: "https://[::1]/",
    });
  });

  it("keeps non-443 explicit ports on http://", () => {
    expect(parseNavigationInput("localhost:3000")).toEqual({
      kind: "url",
      url: "http://localhost:3000/",
    });
    expect(parseNavigationInput("192.168.1.1:8080/admin")).toEqual({
      kind: "url",
      url: "http://192.168.1.1:8080/admin",
    });
    expect(parseNavigationInput("example.com:8080")).toEqual({
      kind: "url",
      url: "http://example.com:8080/",
    });
    expect(parseNavigationInput("printer.local:631")).toEqual({
      kind: "url",
      url: "http://printer.local:631/",
    });
  });

  it("parses .local and .internal local network hostnames as http:// URLs", () => {
    expect(parseNavigationInput("printer.local")).toEqual({
      kind: "url",
      url: "http://printer.local/",
    });
    expect(parseNavigationInput("router.local/settings")).toEqual({
      kind: "url",
      url: "http://router.local/settings",
    });
    expect(parseNavigationInput("app.internal")).toEqual({
      kind: "url",
      url: "http://app.internal/",
    });
    expect(parseNavigationInput("api.corp.internal/health")).toEqual({
      kind: "url",
      url: "http://api.corp.internal/health",
    });
    expect(parseNavigationInput("https://app.internal/login")).toEqual({
      kind: "url",
      url: "https://app.internal/login",
    });
  });

  it("treats bare local/internal tokens, leading dots, unknown TLDs, and phrases as searches", () => {
    expect(parseNavigationInput("local")).toEqual({ kind: "search", query: "local" });
    expect(parseNavigationInput("internal")).toEqual({ kind: "search", query: "internal" });
    expect(parseNavigationInput(".local")).toEqual({ kind: "search", query: ".local" });
    expect(parseNavigationInput(".internal")).toEqual({ kind: "search", query: ".internal" });
    expect(parseNavigationInput("foo..local")).toEqual({ kind: "search", query: "foo..local" });
    expect(parseNavigationInput("my printer.local")).toEqual({
      kind: "search",
      query: "my printer.local",
    });
    expect(parseNavigationInput("hello world")).toEqual({
      kind: "search",
      query: "hello world",
    });
    expect(normalizeNavigationInput("hello world")).toBe(webSearchUrl("hello world"));
  });

  it.each([
    "site:reddit.com best laptop",
    "define: ennui",
    "TypeError: x is not a function",
    "localhost:3000 refused to connect",
  ])("searches for words that hold a colon: %s", (query) => {
    expect(parseNavigationInput(query)).toEqual({ kind: "search", query });
  });

  it.each([
    "https://example.com/my file",
    "https:/example.com/my file",
    "https:example.com/my file",
  ])("opens a pasted address that holds a space: %s", (address) => {
    expect(parseNavigationInput(address)).toEqual({
      kind: "url",
      url: "https://example.com/my%20file",
    });
  });

  it.each([
    "mailto:a@example.com",
    "mailto:a@example.com?subject=Hello there",
    "file:/Users/example/my notes",
    "data:text/plain,hello there",
    "example-app://open?name=my notes",
    "about:blank",
  ])("never searches for an address it does not open: %s", (address) => {
    expect(parseNavigationInput(address)).toEqual({ kind: "invalid" });
  });

  it("preserves standard domain, localhost, IPv4/IPv6, and explicit scheme handling", () => {
    expect(parseNavigationInput("example.com")).toEqual({
      kind: "url",
      url: "https://example.com/",
    });
    expect(parseNavigationInput("localhost")).toEqual({
      kind: "url",
      url: "http://localhost/",
    });
    expect(parseNavigationInput("sub.localhost")).toEqual({
      kind: "url",
      url: "http://sub.localhost/",
    });
    expect(parseNavigationInput("127.0.0.1")).toEqual({
      kind: "url",
      url: "http://127.0.0.1/",
    });
    expect(parseNavigationInput("::1")).toEqual({
      kind: "url",
      url: "http://[::1]/",
    });
    expect(parseNavigationInput("javascript:alert(1)")).toEqual({ kind: "invalid" });
    expect(parseNavigationInput("https://user:pass@example.com/")).toEqual({ kind: "invalid" });
  });
});
