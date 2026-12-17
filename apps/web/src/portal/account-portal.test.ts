import { expect, it } from "vitest";
import { websiteSignInOrigin } from "./account-portal.js";

const portal = { portalOrigin: "https://app.opensteer.com" };
const page = (hostname: string, protocol = "https:") => ({ hostname, protocol });

it("goes through the website only from the Connect address it opened this Opensteer at", () => {
  const connect = "connect-0b9a7c1e-6d43-4f0a-9c51-3a2e8f1d7b64.opensteer.app";
  expect(websiteSignInOrigin(portal, page(connect))).toBe("https://app.opensteer.com");
  // This Opensteer's own address (a Cloud Computer's, a server's, a Mac's on loopback) signs in
  // itself: the website would only send it back with no grant.
  expect(websiteSignInOrigin(portal, page("alex.opensteer.cloud"))).toBeNull();
  expect(websiteSignInOrigin(portal, page("localhost", "http:"))).toBeNull();
  // Nothing that only looks like a Connect address, and nothing without a website.
  expect(websiteSignInOrigin(portal, page(connect, "http:"))).toBeNull();
  expect(websiteSignInOrigin(portal, page("connect-1234.opensteer.app"))).toBeNull();
  expect(websiteSignInOrigin(portal, page(`x${connect}`))).toBeNull();
  expect(websiteSignInOrigin({ portalOrigin: null }, page(connect))).toBeNull();
  expect(websiteSignInOrigin(null, page(connect))).toBeNull();
});
