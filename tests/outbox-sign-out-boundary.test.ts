import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript-5";
import { expect, it } from "vitest";

it("takes a fresh reading of waiting messages only for a change of account or ownership", () => {
  const mobile = "apps/mobile/src/client/mobile-client.ts";
  const phone = "apps/mobile/src/screens/phone-sign-out.ts";
  const account = "apps/web/src/components/places/place-account.tsx";
  const devices = "apps/web/src/components/devices/devices-page.tsx";
  const records = "apps/web/src/host/message-outbox-records.ts";
  const storage = "packages/client/src/host/message-outbox-storage.ts";
  const outbox = "packages/client/src/host/message-outbox.ts";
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
    `${mobile} #clearLocalUserData clear`,
    `${records} forgetBrowserMessageRecords clear`,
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
    `${storage} createMessageOutboxStorage review`,
  ];

  // Each target is a declaration in a specific source. Other features have a review or clear too.
  const operations = ["review", "clear", "count"];
  const targets = new Map([
    [outbox, operations],
    [storage, operations],
    [mobile, ["countUnsent", "#clearOtherAccountData", "#clearLocalUserData"]],
    [phone, ["countUnsent", "withUnsent"]],
    [
      account,
      [
        "useStoredMessages",
        "useUnsentCounts",
        "clearLocalDraftsAndSetup",
        "clearAfterOtherAccount",
      ],
    ],
    [records, ["forgetBrowserMessageRecords"]],
  ]);
  const root = path.resolve(import.meta.dirname, "..");
  const relative = (file: ts.SourceFile) =>
    path.relative(root, file.fileName).split(path.sep).join("/");
  // Keep the program local to the callers, their targets and the host entry point.
  const host = path.join(root, "packages/client/src/host/index.ts");
  const names = new Set([...targets.values()].flat());
  const helpers = [...names].filter((name) => !operations.includes(name));
  function mentionsTarget(file: string) {
    const text = readFileSync(file, "utf8");
    return (
      helpers.some((name) => text.includes(name)) ||
      text.includes("MessageOutboxStorage") ||
      /[."']\s*(?:review|clear|count)\b/u.test(text)
    );
  }
  const sources = ts.sys
    .readDirectory(
      root,
      [".ts", ".tsx"],
      ["**/*.test.ts", "**/*.test.tsx", "**/*.d.ts"],
      ["apps/mobile/src", "apps/web/src", "apps/desktop/src", "packages/client/src/host"],
    )
    .filter(mentionsTarget);
  const program = ts.createProgram([...sources, host], {
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.Preserve,
    types: [],
    noResolve: true,
    lib: ["lib.es5.d.ts"],
    paths: { "@opensteer/client/host": [host] },
  });
  const checker = program.getTypeChecker();
  function operation(call: ts.CallExpression) {
    const callee = call.expression;
    if (ts.isPropertyAccessExpression(callee) && !names.has(callee.name.text)) return;
    if (ts.isIdentifier(callee) && !names.has(callee.text)) {
      const binding = checker.getSymbolAtLocation(callee)?.declarations?.[0];
      // A local variable, destructuring or a renamed import can call a target under another name.
      if (
        !binding ||
        !(
          ts.isVariableDeclaration(binding) ||
          ts.isBindingElement(binding) ||
          (ts.isImportSpecifier(binding) && binding.propertyName)
        )
      )
        return;
    }
    const fn = checker.getResolvedSignature(call)?.declaration;
    if (!fn || ts.isJSDocSignature(fn)) return;
    const file = relative(fn.getSourceFile());
    if (
      file === outbox &&
      !(ts.isInterfaceDeclaration(fn.parent) && fn.parent.name.text === "MessageOutboxStorage")
    )
      return;
    const declaration =
      ts.isArrowFunction(fn) && ts.isVariableDeclaration(fn.parent) ? fn.parent : fn;
    const target = declaration.name?.getText();
    return target && targets.get(file)?.includes(target) ? target : undefined;
  }

  const found: string[] = [];
  for (const source of program.getSourceFiles()) {
    if (source.isDeclarationFile) continue;
    const file = relative(source);
    function visit(node: ts.Node, owner: string) {
      if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name)
        owner = node.name.getText(source);
      if (ts.isCallExpression(node)) {
        const name = operation(node);
        if (name) found.push(`${file} ${owner} ${name}`);
      }
      ts.forEachChild(node, (child) => visit(child, owner));
    }
    visit(source, "module");
  }
  expect(found.sort()).toEqual(allowed.sort());
});
