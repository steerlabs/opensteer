import { describe, expect, it } from "vitest";
import {
  appsDomainTrialWarningMessage,
  isPublicDnsDomain,
  validateCloudComputerAppsDomain,
} from "./app-host-domain.js";

describe("validateCloudComputerAppsDomain", () => {
  const baseOtherDomains = [
    "accounts.opensteer.com",
    "app.opensteer.com",
    "opensteer.com",
    "opensteerapp.com",
    "home-trial.opensteerapp.com",
  ];

  it("accepts a PSL private public suffix without trial opt-in when its site is disjoint", () => {
    expect(
      validateCloudComputerAppsDomain({
        appsDomain: "pages.dev",
        otherDomains: baseOtherDomains,
        trial: false,
        envName: "OPENSTEER_CLOUD_COMPUTER_APPS_DOMAIN",
        trialEnvName: "OPENSTEER_CLOUD_COMPUTER_APPS_DOMAIN_TRIAL",
      }),
    ).toEqual({ isTrial: false });
    expect(
      validateCloudComputerAppsDomain({
        appsDomain: "github.io",
        otherDomains: baseOtherDomains,
        trial: true,
        envName: "OPENSTEER_CLOUD_COMPUTER_APPS_DOMAIN",
        trialEnvName: "OPENSTEER_CLOUD_COMPUTER_APPS_DOMAIN_TRIAL",
      }),
    ).toEqual({ isTrial: false });
  });

  it("refuses a non-public-suffix domain unless trial opt-in is set, and rejects ICANN public suffixes even in trial", () => {
    expect(() =>
      validateCloudComputerAppsDomain({
        appsDomain: "apps.example-usercontent.com",
        otherDomains: baseOtherDomains,
        trial: false,
        envName: "OPENSTEER_CLOUD_COMPUTER_APPS_DOMAIN",
        trialEnvName: "OPENSTEER_CLOUD_COMPUTER_APPS_DOMAIN_TRIAL",
      }),
    ).toThrow(/OPENSTEER_CLOUD_COMPUTER_APPS_DOMAIN_TRIAL/u);

    expect(
      validateCloudComputerAppsDomain({
        appsDomain: "apps.example-usercontent.com",
        otherDomains: baseOtherDomains,
        trial: true,
        envName: "OPENSTEER_CLOUD_COMPUTER_APPS_DOMAIN",
        trialEnvName: "OPENSTEER_CLOUD_COMPUTER_APPS_DOMAIN_TRIAL",
      }),
    ).toEqual({ isTrial: true });

    for (const icannSuffix of ["com", "co.uk", "org.uk"]) {
      expect(
        () =>
          validateCloudComputerAppsDomain({
            appsDomain: icannSuffix,
            otherDomains: baseOtherDomains,
            trial: true,
            envName: "OPENSTEER_CLOUD_COMPUTER_APPS_DOMAIN",
            trialEnvName: "OPENSTEER_CLOUD_COMPUTER_APPS_DOMAIN_TRIAL",
          }),
        icannSuffix,
      ).toThrow();
    }
  });

  it("refuses any apps domain sharing a registrable site with Account, portal, website, Connect, or Homes", () => {
    for (const sameSite of [
      "apps.opensteer.com",
      "opensteer.com",
      "accounts.opensteer.com",
      "cc-apps.opensteerapp.com",
      "home-trial.opensteerapp.com",
      "opensteerapp.com",
    ]) {
      expect(
        () =>
          validateCloudComputerAppsDomain({
            appsDomain: sameSite,
            otherDomains: baseOtherDomains,
            trial: true,
            envName: "OPENSTEER_CLOUD_COMPUTER_APPS_DOMAIN",
            trialEnvName: "OPENSTEER_CLOUD_COMPUTER_APPS_DOMAIN_TRIAL",
          }),
        sameSite,
      ).toThrow(/registrable site/u);
    }

    // Even a private public suffix is refused if any served host lives under it.
    expect(() =>
      validateCloudComputerAppsDomain({
        appsDomain: "pages.dev",
        otherDomains: ["home.pages.dev"],
        trial: false,
        envName: "OPENSTEER_CLOUD_COMPUTER_APPS_DOMAIN",
        trialEnvName: "OPENSTEER_CLOUD_COMPUTER_APPS_DOMAIN_TRIAL",
      }),
    ).toThrow(/registrable site/u);
  });

  it("rejects non-public and reserved DNS domains even under trial opt-in and formats a plain trial startup warning", () => {
    for (const nonPublic of [
      "localhost",
      "apps.localhost",
      "apps.local",
      "apps.internal",
      "apps.home.arpa",
      "apps.arpa",
      "apps.invalid",
      "apps.test",
      "apps.example",
      "example.com",
      "apps.example.com",
      "apps.example.net",
      "apps.example.org",
      "apps.onion",
      "apps.alt",
    ]) {
      expect(isPublicDnsDomain(nonPublic), nonPublic).toBe(false);
    }
    for (const reservedOrUnknown of [
      "apps.test",
      "apps.example",
      "example.com",
      "apps.example.com",
      "apps.example.net",
      "apps.example.org",
      "apps.onion",
      "apps.alt",
      "apps.nonexistenttld",
    ]) {
      expect(
        () =>
          validateCloudComputerAppsDomain({
            appsDomain: reservedOrUnknown,
            otherDomains: baseOtherDomains,
            trial: true,
            envName: "OPENSTEER_CLOUD_COMPUTER_APPS_DOMAIN",
            trialEnvName: "OPENSTEER_CLOUD_COMPUTER_APPS_DOMAIN_TRIAL",
          }),
        reservedOrUnknown,
      ).toThrow();
    }
    const warning = appsDomainTrialWarningMessage("apps.example-usercontent.com");
    expect(warning).toContain("apps.example-usercontent.com");
    expect(warning).toContain("share a browser site with each other (never with Homes)");
    expect(warning).toContain("weekly certificate authority quota");
  });
});
