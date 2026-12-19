// Browser HTTP servers are born with their root hooks. An encapsulated plugin inherits
// them, so the check doesn't need a second, manually maintained route list.
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript-5";

const root = fileURLToPath(new URL("../", import.meta.url));
const roots = new Map([
  ["apps/host/src/server.ts", "homeCookiePolicy"],
  ["apps/control-plane/src/server/server.ts", "accountCookiePolicy"],
]);
// The one reviewed reader of raw request fields. It counts Authorization and Origin, and the
// gate has already removed what it withheld from that list.
const rawHeaderReaders = new Set(["apps/host/src/identity/request-credential-headers.ts"]);
// Only scripts/test-vm/capture-native-traces.sh in its VM directory. Ephemeral loopback port, no user requests or cookies.
const reviewedHttpLoads = new Map([
  ["apps/web/src/components/remote-editing/native-trace.cjs", 'require("node:http")'],
]);
// Raw upgrades run outside Fastify. Review the credential and Origin checks before
// adding a listener, including a second one in a file already on this list.
const reviewedUpgradeListeners = new Map([
  ["apps/host/src/server.ts", 1],
  ["apps/host/src/server/connection-drain.ts", 1],
  ["apps/host/src/server/runner-ingress.ts", 1],
  ["apps/host/src/computer-use/computer-use-display-routes.ts", 1],
  ["apps/host/src/media/media-routes.ts", 1],
  ["apps/host/src/shell/shell-routes.ts", 1],
  ["apps/host/src/plugins/plugin-page-gateway.ts", 2], // Server and upstream response.
]);
const listenerMethods = ["on", "once", "addListener", "prependListener", "prependOnceListener"];
// Each of these events hands a listener the raw request, before any Fastify hook.
const requestEvents = ["request", "checkContinue", "checkExpectation"];
const fastifyModule = (name) => name === "fastify" || name?.startsWith("fastify/");
const httpModule = (name) => /^(?:node:)?http(?:s|2)?$/u.test(name);
const createsRequire = (node) =>
  node &&
  ts.isCallExpression(node) &&
  (ts.isIdentifier(node.expression) ? node.expression.text : node.expression.name?.text) ===
    "createRequire";
const scopes = [
  "apps/host/src",
  "apps/control-plane/src",
  "apps/marketing/src",
  "apps/marketing/public",
  "apps/web/public",
  "apps/web/src",
  "packages/identity/src",
  "packages/shared/src",
];

function sourceFiles(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(
      (file) =>
        file.isFile() &&
        /\.(?:[cm]?[jt]sx?|html)$/u.test(file.name) &&
        !/\.(?:test|test-support|spec|d)\./u.test(file.name),
    )
    .map((file) => join(file.parentPath, file.name));
}

export function checkSource(path, source, expectedPolicy) {
  const errors = [];
  if (
    !expectedPolicy &&
    !/fastify|http(?:s|2)?["'`]|cookie|domain\s*=|posthog|rawHeaders|["'`](?:request|checkContinue|checkExpectation|upgrade)["'`]/iu.test(
      source,
    )
  )
    return errors;
  // Inline script in marketing pages and HTML response templates never goes through an
  // import. Keep it out of the cookie and analytics business as well.
  if (
    /\bdocument\s*\.\s*cookie\s*=(?!=)|\bcookieStore\s*\.\s*(?:set|delete)\s*\(|\bposthog\s*\.\s*init\s*\(/iu.test(
      source,
    )
  )
    errors.push(`${path} Browser storage must go through the reviewed server writer`);
  if (path.endsWith(".html")) return errors;
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const fail = (node, message) =>
    errors.push(
      `${path}:${file.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${message}`,
    );
  let servers = 0;
  let upgrades = 0;
  let httpLoads = 0;
  const loaders = new Set(["require"]);
  // Default and namespace imports of the HTTP modules, by local name.
  const httpModules = new Set();
  const text = (node) => node?.getText(file);
  const mutable = (node) =>
    ts.isBinaryExpression(node.parent) &&
    node.parent.left === node &&
    ts.isAssignmentOperator(node.parent.operatorToken.kind);
  function visit(node) {
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) {
      const name = node.moduleSpecifier.text;
      const bindings = node.importClause?.namedBindings;
      if (name === "fastify") {
        if (
          bindings &&
          (!ts.isNamedImports(bindings) ||
            bindings.elements.some(
              (item) => !item.isTypeOnly && item.name.text !== "LogController",
            ))
        )
          fail(node, "Server factories must use the wrapped Fastify default import");
        if (
          node.importClause?.name &&
          (!expectedPolicy || node.importClause.name.text !== "Fastify")
        )
          fail(node, "Unexpected browser server factory");
      }
      if (
        httpModule(name) &&
        bindings &&
        ts.isNamedImports(bindings) &&
        bindings.elements.some(
          (item) =>
            !item.isTypeOnly &&
            ["createServer", "createSecureServer", "Server"].includes(
              (item.propertyName ?? item.name).text,
            ),
        )
      )
        fail(node, "Use the existing browser server");
      if (httpModule(name)) {
        if (node.importClause?.name) httpModules.add(node.importClause.name.text);
        if (bindings && ts.isNamespaceImport(bindings)) httpModules.add(bindings.name.text);
      }
    }
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      httpModules.has(node.expression.text) &&
      ["createServer", "createSecureServer", "Server", "Http2ServerRequest"].includes(
        node.name.text,
      )
    )
      fail(node, "Use the existing browser server");
    if (
      ts.isExportDeclaration(node) &&
      !node.isTypeOnly &&
      node.moduleSpecifier &&
      fastifyModule(node.moduleSpecifier.text) &&
      (!node.exportClause ||
        !ts.isNamedExports(node.exportClause) ||
        node.exportClause.elements.some((item) => !item.isTypeOnly))
    )
      fail(node, "Use the existing browser server");
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      createsRequire(node.initializer)
    )
      loaders.add(node.name.text);
    if (
      ts.isExternalModuleReference(node) &&
      !node.parent.isTypeOnly &&
      httpModule(node.expression.text)
    )
      fail(node, "Use the existing browser server");
    if (
      ts.isCallExpression(node) &&
      node.arguments[0] &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      const callee = node.expression;
      const method = ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression)
          ? callee.argumentExpression.text
          : undefined;
      // "fastify" can go through any loader, including a wrapper. "http" and "https"
      // also occur as protocol names, so check them only at known loaders.
      const first = node.arguments[0].text;
      if (fastifyModule(first)) fail(node, "Use the existing browser server");
      if (
        httpModule(first) &&
        (callee.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(callee) && loaders.has(callee.text)) ||
          method === "require" ||
          createsRequire(callee))
      ) {
        httpLoads++;
        if (httpLoads > 1 || reviewedHttpLoads.get(path) !== text(node))
          fail(node, "Use the existing browser server");
      }
      if (listenerMethods.includes(method)) {
        if (requestEvents.includes(first))
          fail(node, "Answer browser requests through Fastify, after the cookie policy");
        if (first === "upgrade") {
          upgrades++;
          if (upgrades > (reviewedUpgradeListeners.get(path) ?? 0))
            fail(node, "Review authentication and Origin checks for this raw upgrade listener");
        }
      }
    }
    if (
      ((ts.isPropertyAccessExpression(node) && node.name.text === "rawHeaders") ||
        (ts.isElementAccessExpression(node) &&
          ts.isStringLiteralLike(node.argumentExpression) &&
          node.argumentExpression.text === "rawHeaders")) &&
      !rawHeaderReaders.has(path)
    )
      fail(node, "Read request fields through request.headers, after the cookie policy");
    if (ts.isIdentifier(node) && node.text === "Fastify" && !ts.isImportClause(node.parent)) {
      const call = node.parent;
      const outer = call.parent;
      if (
        !expectedPolicy ||
        !ts.isCallExpression(call) ||
        call.expression !== node ||
        !ts.isCallExpression(outer) ||
        text(outer.expression) !== "withBrowserCookies" ||
        outer.arguments[0] !== call ||
        text(outer.arguments[1]) !== expectedPolicy + "(dependencies)"
      )
        fail(node, "Wrap Fastify at construction with the service cookie policy");
      servers++;
    }
    if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) {
      if (/(?:^|;)\s*domain\s*=/iu.test(node.text) || /^\s*set-cookie\s*:/imu.test(node.text))
        fail(node, "Cookie domains and raw cookie header lines are forbidden");
      if (node.text === "posthog-js" || node.text.startsWith("posthog-js/"))
        fail(node, "Browser analytics must use origin-local storage and pass cookie review");
    }
    if (
      ts.isPropertyAssignment(node) &&
      ["crossSubDomainCookies", "cross_subdomain_cookie"].includes(node.name.text)
    ) {
      const value = node.initializer;
      if (
        value.kind !== ts.SyntaxKind.FalseKeyword &&
        !(
          ts.isObjectLiteralExpression(value) &&
          value.properties.length === 1 &&
          value.properties[0].name?.text === "enabled" &&
          value.properties[0].initializer?.kind === ts.SyntaxKind.FalseKeyword
        )
      )
        fail(node, "Cross-domain cookie storage is forbidden");
    }
    if (ts.isStringLiteralLike(node) && node.text.toLowerCase() === "set-cookie") {
      const parent = node.parent;
      const read =
        (ts.isCallExpression(parent) &&
          ts.isPropertyAccessExpression(parent.expression) &&
          ["get", "getHeader", "hasHeader", "removeHeader"].includes(
            parent.expression.name.text,
          )) ||
        (ts.isElementAccessExpression(parent) && !mutable(parent)) ||
        (ts.isBinaryExpression(parent) &&
          [
            ts.SyntaxKind.EqualsEqualsEqualsToken,
            ts.SyntaxKind.ExclamationEqualsEqualsToken,
          ].includes(parent.operatorToken.kind)) ||
        (ts.isArrayLiteralExpression(parent) &&
          ts.isVariableDeclaration(parent.parent) &&
          text(parent.parent.name) === "hopHeaders") ||
        (ts.isArrayLiteralExpression(parent) &&
          ts.isNewExpression(parent.parent) &&
          text(parent.parent.expression) === "Set");
      if (!read) fail(node, "Use writeCookies or cookieHeaders");
    }
    if (
      (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
      ((text(node.expression)?.endsWith("document") &&
        mutable(node) &&
        (node.name?.text ?? node.argumentExpression?.text) === "cookie") ||
        (text(node.expression)?.endsWith("cookieStore") &&
          ["set", "delete"].includes(node.name?.text ?? node.argumentExpression?.text)))
    )
      fail(node, "Only the server cookie writer may set cookies");
    ts.forEachChild(node, visit);
  }
  visit(file);
  if (expectedPolicy && servers !== 1)
    errors.push(`${path} must have exactly one wrapped browser server`);
  return errors;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(
      "Usage: node scripts/check-browser-boundary.mjs\nCheck browser route registration, cookie writers and analytics settings.",
    );
    process.exit(0);
  }
  const errors = [];
  for (const dir of ["apps/web", "apps/marketing"]) {
    for (const page of readdirSync(join(root, dir)).filter((value) => value.endsWith(".html")))
      errors.push(...checkSource(`${dir}/${page}`, readFileSync(join(root, dir, page), "utf8")));
  }
  for (const dir of scopes) {
    for (const fullPath of sourceFiles(join(root, dir))) {
      const path = relative(root, fullPath).replaceAll("\\", "/");
      if (
        path === "packages/shared/src/browserCookies.ts" ||
        path === "apps/host/src/server/test-host-api-context.ts"
      )
        continue;
      errors.push(...checkSource(path, readFileSync(fullPath, "utf8"), roots.get(path)));
      roots.delete(path);
    }
  }
  for (const missing of roots.keys()) errors.push(`Missing browser service ${missing}`);
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exitCode = 1;
  }
}
