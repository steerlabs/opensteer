import { expect, it } from "vitest";
import { agreedToIncludedAi, agreementFor, beforeYouStartLinks } from "./before-you-start.js";
import { BrowserTermsSchema } from "./browser-only.js";
import { loadCloudComputerConfig } from "./config.js";
import { agreementLine, cloudComputerAgreementBody } from "./portal-pages.js";

const account = { accountHref: "/account", email: "sam@example.com", signOutAction: "/out" };
const preview = { contact: "help@example.com", freeUntil: "2030-03-07" };
const variants = [
  [false, false],
  [true, false],
  [false, true],
  [true, true],
] as const;

it("gives each of the four texts a version of its own, which the Account can keep", () => {
  const versions = variants.map(([included, browser]) => agreementFor(included, browser).version);
  expect(new Set(versions).size).toBe(4);
  for (const version of versions) {
    expect(BrowserTermsSchema.safeParse(version).success).toBe(true);
    // Whoever agreed to an earlier draft is asked again.
    expect(Number(/-draft-(\d+)/u.exec(version)?.[1])).toBeGreaterThanOrEqual(14);
  }
});

it.each(variants)(
  "has ten points, one on AI and one on the browser (%s, %s)",
  (included, browser) => {
    const { agree, points } = agreementFor(included, browser);
    const words = points.join("\n");
    expect(points).toHaveLength(10);
    expect(points.map((point) => /^\*\*(.+?)\*\*/u.exec(point)?.[1])).toEqual([
      "Who can see my work?",
      "Your agents can act as you.",
      "Keep a copy of important work elsewhere.",
      "Keep sensitive work off this computer.",
      "Choose your AI.",
      "What can I open?",
      "What we record.",
      "How much data can I use?",
      "Your Cloud Computer is free until {DATE}.",
      "To leave earlier,",
    ]);

    // Everybody can use an AI of their own, by a plan or a key.
    expect(points[4]).toMatch(/plan or add an API key/u);
    expect(points[4]).toContain("open Settings → AI");
    for (const said of [
      "the AI we include",
      "We cover up to $5 or 1,000 calls a week, whichever comes first.",
      "At the weekly limit, wait until Thursday at 18:00 UTC or choose your own AI.",
      "Included AI ends early if the shared budget runs out.",
      "pass through Opensteer to Anthropic",
    ])
      expect(words.includes(said), said).toBe(included);
    expect(words).not.toMatch(/Included AI is off|free model|\b(8|eight|10|ten) weeks\b/iu);

    expect(words.includes("Your Cloud Computer has its own browser.")).toBe(browser);
    expect(words.includes("A cloud browser isn't available yet.")).toBe(!browser);

    // The person deletes on their page: no mail does it, and no day is promised for the last copy.
    expect(points[9]).toContain("on your Cloud Computer page, type “delete” and confirm");
    expect(words).not.toMatch(/write “delete”|17 days|56 days/u);
    expect(agree).toBe(
      "I’m 18 or older, I live in the United States, and I agree to the [Terms](terms.md) and the [Acceptable Use](acceptable-use.md) rules.",
    );
  },
);

it("takes only a text that names the included AI for a yes to it", () => {
  for (const [included, browser] of variants)
    expect(agreedToIncludedAi(agreementFor(included, browser).version)).toBe(included);
  for (const other of [null, undefined, "", "2026-12-29-draft-13.ai3"])
    expect(agreedToIncludedAi(other)).toBe(false);
});

it.each(variants)(
  "leaves no mark over, and every link leads somewhere (%s, %s)",
  (included, browser) => {
    const { agree, points } = agreementFor(included, browser);
    for (const line of [...points, agree]) {
      expect(line).not.toMatch(/⚖|<!--|SWAP|WAITS/u);
      expect(agreementLine(line, preview)).not.toMatch(/\{[A-Z]+\}|\*\*|\]\(/u);
    }
    const shown = points.map((point) => agreementLine(point, preview)).join("\n");
    expect(shown).toContain("free until March 7.");
    expect(shown).toContain("help@example.com");
  },
);

/** The Account's settings for people who are given one, with nothing for sale. */
const settings = (included: boolean, browser: boolean) => ({
  OPENSTEER_CLOUD_COMPUTER_PROVISIONER_EMAIL: "home@example.iam.gserviceaccount.com",
  OPENSTEER_CLOUD_COMPUTER_DOMAIN: "homes.example.com",
  OPENSTEER_CLOUD_COMPUTER_REGION: "us-central1-a",
  OPENSTEER_CLOUD_COMPUTER_SERVER_TYPE: "e2-standard-2",
  OPENSTEER_CLOUD_COMPUTER_RELEASE_JSON: JSON.stringify({
    version: "1.0.0",
    installerUrl: "https://releases.example.com/install",
    installerSha256: "a".repeat(64),
    images: Object.fromEntries(
      ["host", "runner", "browser-runtime", "browser-egress", "channel-runtime", "gateway"].map(
        (name) => [name, `registry.example.com/${name}@sha256:${"b".repeat(64)}`],
      ),
    ),
  }),
  OPENSTEER_CLOUD_COMPUTER_PLAN_NAME: "Personal",
  OPENSTEER_CLOUD_COMPUTER_CURRENCY: "usd",
  OPENSTEER_CLOUD_COMPUTER_PRICE_MINOR: "2900",
  OPENSTEER_CLOUD_COMPUTER_SALES: "closed",
  OPENSTEER_CLOUD_COMPUTER_PERSONAL_LINUX: "true",
  OPENSTEER_CLOUD_COMPUTER_PREVIEW_JSON: JSON.stringify({
    contact: "help@example.com",
    freeUntil: "2030-03-14",
    from: "2030-01-03",
  }),
  OPENSTEER_CLOUD_COMPUTER_OWN_BROWSER: String(browser),
  OPENSTEER_CLOUD_COMPUTER_INCLUDED_AI_JSON: included
    ? JSON.stringify({
        ca: "-----BEGIN CERTIFICATE-----\ndGVzdA==\n-----END CERTIFICATE-----\n",
        origin: "https://10.0.0.1:4000",
        signingSecret: "12".repeat(32),
      })
    : "",
});

it.each(variants)("shows the text its settings ask for, whole (%s, %s)", (included, browser) => {
  const given = loadCloudComputerConfig(settings(included, browser))!.preview!;
  const page = cloudComputerAgreementBody({ account, preview: { ...given, ...preview } });
  const { agree, points, title, version } = agreementFor(included, browser);
  expect(page.match(/<li>/gu)).toHaveLength(10);
  for (const line of [...points, agree]) expect(page).toContain(agreementLine(line, preview));
  expect(page).toContain(title);
  for (const address of Object.values(beforeYouStartLinks)) expect(address).toMatch(/^https:/u);
  expect(page).toContain(`name="version" value="${version}"`);
  // One button agrees, and it is the only one.
  expect(page.match(/btn--primary/gu)).toHaveLength(1);
});

it("doesn't start with a browser in the text and a machine without room for it", () => {
  const small = { OPENSTEER_CLOUD_COMPUTER_SERVER_TYPE: "e2-medium" };
  expect(() => loadCloudComputerConfig({ ...settings(false, true), ...small })).toThrow(
    /OWN_BROWSER needs a OPENSTEER_CLOUD_COMPUTER_SERVER_TYPE with room/u,
  );
  expect(loadCloudComputerConfig({ ...settings(false, false), ...small })?.serverType).toBe(
    "e2-medium",
  );
});

it("fills in the marks, and takes nothing else in a line for markup", () => {
  expect(agreementLine("**Free** until {DATE}. <b>{CONTACT}</b> [Terms](terms.md)", preview)).toBe(
    '<strong>Free</strong> until March 7. &lt;b&gt;help@example.com&lt;/b&gt; <a href="https://opensteer.com/terms" target="_blank" rel="noopener">Terms</a>',
  );
  // The person's own day comes with its hour, and reads the same.
  expect(agreementLine("{DATE}", { ...preview, freeUntil: "2030-03-21T17:00:00.000Z" })).toBe(
    "March 21",
  );
  expect(() => agreementLine("[Other](other.md)", preview)).toThrow(/other\.md/u);
});
