import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import ts from "typescript-5";
import { expect, it } from "vitest";

it("takes a fresh reading of waiting messages only for a change of account or ownership", () => {
  const mobile = "apps/mobile/src/client/mobile-client.ts";
  const phone = "apps/mobile/src/screens/phone-sign-out.ts";
  const account = "apps/web/src/components/places/place-account.tsx";
  const devices = "apps/web/src/components/devices/devices-page.tsx";
  const ownReading = [
    `${mobile} #leaveAccountIphoneApps review`,
    `${mobile} #removeEntriesNotOwned review`,
    `${account} clearAfterOtherAccount review`,
  ];
  // Other readings reach a question. Follow the shared helpers as far as the screens.
  const questions = [
    `${mobile} countUnsent review`,
    `${phone} withUnsent countUnsent`,
    `${phone} confirmPhoneLeaves withUnsent`,
    `${phone} signOutOfAccount withUnsent`,
    `${account} useStoredMessages review`,
    `${account} useUnsentCounts useStoredMessages`,
    `${account} BrowserSignOutDialog useUnsentCounts`,
    `${account} SignOutDialog useUnsentCounts`,
    `${devices} DevicesSection useUnsentCounts`,
  ];
  const clearing = [
    `${mobile} #removeNow #clearOtherAccountData`,
    `${mobile} #leaveAccountIphoneApps #clearOtherAccountData`,
    `${mobile} #clearOtherAccountData #clearLocalUserData`,
    `${mobile} #signOutNow #clearLocalUserData`,
    `${mobile} signOutAccount #clearLocalUserData`,
    `${account} clearLocalDraftsAndSetup forgetBrowserMessageRecords`,
    `${account} SignOutDialog clearLocalDraftsAndSetup`,
    `${account} SignOutProgress clearLocalDraftsAndSetup`,
    `${account} clearAfterOtherAccount clearLocalDraftsAndSetup`,
    `${devices} signOut clearLocalDraftsAndSetup`,
    "apps/web/src/components/places/desktop-entry.tsx DesktopWhere clearLocalDraftsAndSetup",
    "apps/web/src/components/browser-account.tsx endThisBrowsersSession clearLocalDraftsAndSetup",
    "apps/web/src/desktop/desktop-app.tsx DesktopAppSurfaces clearAfterOtherAccount",
  ];
  const allowed = [
    ...ownReading,
    ...questions,
    ...clearing,
    // The storage count returns only a number. It cannot authorize a removal.
    "packages/client/src/host/message-outbox-storage.ts createMessageOutboxStorage review",
  ];
  const calls = new Set(allowed.map((entry) => entry.split(" ")[2]!));
  const names = [...calls];
  const root = path.resolve(import.meta.dirname, "..");
  const found: string[] = [];
  for (const dir of [
    "apps/mobile/src",
    "apps/web/src",
    "apps/desktop/src",
    "packages/client/src/host",
  ]) {
    for (const file of readdirSync(path.join(root, dir), {
      recursive: true,
      withFileTypes: true,
    })) {
      if (!file.isFile() || !/\.tsx?$/u.test(file.name) || /\.(test|d)\.tsx?$/u.test(file.name))
        continue;
      const filename = path.join(file.parentPath, file.name);
      const text = readFileSync(filename, "utf8");
      if (!names.some((name) => text.includes(name))) continue;
      const relative = path.relative(root, filename).split(path.sep).join("/");
      const source = ts.createSourceFile(filename, text, ts.ScriptTarget.Latest);
      function visit(node: ts.Node, owner: string) {
        if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name)
          owner = node.name.getText(source);
        if (ts.isCallExpression(node)) {
          const callee = node.expression;
          const name = ts.isPropertyAccessExpression(callee)
            ? callee.name.text
            : ts.isIdentifier(callee)
              ? callee.text
              : "";
          if (calls.has(name)) found.push(`${relative} ${owner} ${name}`);
        }
        ts.forEachChild(node, (child) => visit(child, owner));
      }
      visit(source, "module");
    }
  }
  expect(found.sort()).toEqual(allowed.sort());
});
