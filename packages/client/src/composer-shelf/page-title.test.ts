import { describe, expect, it } from "vitest";
import { cleanPageTitle, displayHost, pageHost } from "./page-title.js";

/*
 * What a page piece prints. What can go wrong: an unread count or the site's
 * own name crowds out the words that say which page it is; a title that is
 * only the site's name is emptied; a separator inside the page's own words is
 * taken for the site's.
 */
describe("cleanPageTitle", () => {
  it.each([
    ["(15) Messaging | LinkedIn", "https://www.linkedin.com/messaging/", "Messaging"],
    ["(99+) Inbox - Gmail", "https://gmail.com/", "Inbox"],
    [
      "Inbox (49,238) - timjang3@gmail.com - Gmail",
      "https://mail.google.com/mail/u/0/#inbox",
      "Inbox (49,238) - timjang3@gmail.com",
    ],
    ["Home - X", "https://x.com/home", "Home"],
    ["Q4 roadmap - Google Docs", "https://docs.google.com/document/d/1", "Q4 roadmap"],
    [
      "Pull requests · opensteer/opensteer · GitHub",
      "https://github.com/pulls",
      "Pull requests · opensteer/opensteer",
    ],
    [
      "How to center a div — Stack Overflow",
      "https://stackoverflow.com/q/1",
      "How to center a div",
    ],
    ["Tokyo – Wikipedia", "https://en.wikipedia.org/wiki/Tokyo", "Tokyo"],
    ["Dashboard | localhost", "http://localhost:3000/", "Dashboard"],
  ])("cleans %j on %s", (title, url, expected) => {
    expect(cleanPageTitle(title, url)).toBe(expected);
  });

  it("keeps a suffix that is not the site's own name", () => {
    expect(cleanPageTitle("Kyoto - Travel guide", "https://example.com/kyoto")).toBe(
      "Kyoto - Travel guide",
    );
    expect(cleanPageTitle("Inbox - Gmail", "https://mail.example.org/")).toBe("Inbox - Gmail");
  });

  it("never empties a title that is only the site's name", () => {
    expect(cleanPageTitle("LinkedIn", "https://www.linkedin.com/")).toBe("LinkedIn");
    expect(cleanPageTitle(" | LinkedIn", "https://www.linkedin.com/")).toBe("| LinkedIn");
    expect(cleanPageTitle("(3) ", "https://www.linkedin.com/")).toBe("(3)");
  });

  it("drops the count without an address, and names the host when there is no title", () => {
    expect(cleanPageTitle("(2) Notifications", null)).toBe("Notifications");
    expect(cleanPageTitle("   ", "https://www.example.com/a")).toBe("example.com");
    expect(cleanPageTitle("", null)).toBe("");
  });

  it("collapses runs of whitespace", () => {
    expect(cleanPageTitle("  Release\n notes  |  GitHub ", "https://github.com/")).toBe(
      "Release notes",
    );
  });

  it("reads hosts only from web addresses", () => {
    expect(pageHost("https://WWW.Example.com/path")).toBe("www.example.com");
    expect(pageHost("about:blank")).toBeNull();
    expect(pageHost("file:///Users/me/a.html")).toBeNull();
    expect(pageHost("not a url")).toBeNull();
    expect(pageHost(undefined)).toBeNull();
    expect(displayHost("www.example.com")).toBe("example.com");
  });
});
