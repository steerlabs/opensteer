import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript-5";
import { describe, expect, it } from "vitest";

// Static TypeScript guard for sign-out and account-change outbox readings and clearings.
// Does not try to trace aliases stored in arbitrary objects or arrays, inferred callback
// parameters, or renamed destructuring from `any`.

const mobile = "apps/mobile/src/client/mobile-client.ts";
const phone = "apps/mobile/src/screens/phone-sign-out.ts";
const account = "apps/web/src/components/places/place-account.tsx";
const devices = "apps/web/src/components/devices/devices-page.tsx";
const records = "apps/web/src/host/message-outbox-records.ts";
const storage = "packages/client/src/host/message-outbox-storage.ts";
const outbox = "packages/client/src/host/message-outbox.ts";

const allowed = [
  // Own readings that clear entries belonging to another account.
  `${mobile} #leaveAccountIphoneApps review`,
  `${mobile} #removeEntriesNotOwned review`,
  `${account} clearAfterOtherAccount review`,
  // Other readings reach a question. Follow the shared helpers as far as the screens.
  `${mobile} countUnsent review`,
  `${phone} withUnsent countUnsent`,
  `${phone} confirmPhoneLeaves withUnsent`,
  `${phone} signOutOfAccount withUnsent`,
  `${account} useStoredMessages review`,
  `${account} useUnsentCounts useStoredMessages`,
  `${account} BrowserSignOutDialog useUnsentCounts`,
  `${account} SignOutDialog useUnsentCounts`,
  `${devices} DevicesSection useUnsentCounts`,
  // Clearing paths.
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
  // The storage count returns only a number. It cannot authorize a removal.
  `${storage} createMessageOutboxStorage review`,
];

// Each target is a declaration in a specific source. Other features have a review, clear or count too.
const operations = ["review", "clear", "count"] as const;
const operationSet = new Set<string>(operations);
const targets = new Map<string, readonly string[]>([
  [outbox, operations],
  [storage, operations],
  [mobile, ["countUnsent", "#clearOtherAccountData", "#clearLocalUserData"]],
  [phone, ["countUnsent", "withUnsent"]],
  [
    account,
    ["useStoredMessages", "useUnsentCounts", "clearLocalDraftsAndSetup", "clearAfterOtherAccount"],
  ],
  [records, ["forgetBrowserMessageRecords"]],
]);
const names = new Set([...targets.values()].flat());
const helpers = new Set([...names].filter((name) => !operationSet.has(name)));
const safeOutboxMembers = new Set([
  "load",
  "put",
  "replace",
  "claim",
  "forgetMigrations",
  "forgetHandoff",
  "remove",
  "beforeMove",
  "exclusive",
  "subscribe",
]);
const promiseCallbacks = new Set(["then", "catch", "finally"]);
const scanDirs = [
  "apps/mobile/src",
  "apps/web/src",
  "apps/desktop/src",
  "packages/client/src",
] as const;

const root = path.resolve(import.meta.dirname, "..");
const targetFullPaths = [...targets.keys()].map((file) => path.join(root, file));
const reactVirtualPath = path.join(root, "__virtual_react__.d.ts");
// Minimal React 19 declarations so hooks and refs preserve generic types without node_modules.
const reactVirtualTypes = `
export type ReactNode = unknown;
export type ReactElement<P = unknown> = { props: P };
export type RefObject<T> = { current: T };
export type MutableRefObject<T> = { current: T };
export type Ref<T> = RefObject<T | null> | ((instance: T | null) => void) | null;
export type ComponentProps<T> = T extends (props: infer P) => unknown ? P : Record<string, unknown>;
export type Context<T> = { Provider: unknown; Consumer: unknown; _t?: T };
export function createContext<T>(defaultValue: T): Context<T>;
export function useContext<T>(context: Context<T>): T;
export function use<T>(usable: Context<T> | PromiseLike<T>): T;
export function useState<S>(initialState: S | (() => S)): [S, (value: S | ((prev: S) => S)) => void];
export function useState<S = undefined>(): [S | undefined, (value: S | undefined | ((prev: S | undefined) => S | undefined)) => void];
export function useRef<T>(initialValue: T): RefObject<T>;
export function useRef<T>(initialValue: T | null): RefObject<T | null>;
export function useRef<T = undefined>(): RefObject<T | undefined>;
export function useMemo<T>(factory: () => T, deps: readonly unknown[] | undefined): T;
export function useCallback<T extends (...args: never[]) => unknown>(callback: T, deps: readonly unknown[]): T;
export function useEffectEvent<T extends (...args: never[]) => unknown>(callback: T): T;
export function useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void;
export function useLayoutEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void;
export function useImperativeHandle<T, R extends T>(ref: Ref<T> | undefined, init: () => R, deps?: readonly unknown[]): void;
export function useSyncExternalStore<Snapshot>(subscribe: (onStoreChange: () => void) => () => void, getSnapshot: () => Snapshot, getServerSnapshot?: () => Snapshot): Snapshot;
export function useReducer<S, A>(reducer: (state: S, action: A) => S, initialState: S): [S, (action: A) => void];
export function useDeferredValue<T>(value: T): T;
export function useTransition(): [boolean, (callback: () => void) => void];
export function useOptimistic<State, Action = State>(passthrough: State, reducer?: (state: State, action: Action) => State): [State, (action: Action) => void];
export function useActionState<State>(action: (state: Awaited<State>) => State | Promise<State>, initialState: Awaited<State>): [Awaited<State>, () => void, boolean];
export function useActionState<State, Payload>(action: (state: Awaited<State>, payload: Payload) => State | Promise<State>, initialState: Awaited<State>): [Awaited<State>, (payload: Payload) => void, boolean];
export function useId(): string;
export function memo<T>(component: T): T;
export function forwardRef<T, P = Record<string, never>>(render: (props: P, ref: Ref<T>) => ReactNode): (props: P) => ReactNode;
export function createElement(type: unknown, props?: unknown, ...children: unknown[]): ReactElement;
export function cloneElement<P>(element: ReactElement<P>, props?: Partial<P>, ...children: unknown[]): ReactElement<P>;
export function lazy<T>(factory: () => Promise<{ default: T }>): T;
export const Fragment: unknown;
export const StrictMode: unknown;
export const Suspense: unknown;
export const Children: {
  count(children: unknown): number;
  toArray(children: unknown): unknown[];
  map<T, C>(children: C | readonly C[], fn: (child: C, index: number) => T): T[];
};
declare const React: typeof import("./__virtual_react__");
export default React;
`;

interface ScanResult {
  readonly found: string[];
  readonly unresolved: string[];
  readonly missingTargets: string[];
}

interface WorkspaceExportRule {
  readonly prefix: string;
  readonly suffix: string;
  readonly targetPrefix: string;
  readonly targetSuffix: string;
}

interface WorkspaceExports {
  readonly exact: Map<string, string>;
  readonly patterns: WorkspaceExportRule[];
}

const compilerOptions: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2024,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  jsx: ts.JsxEmit.Preserve,
  strict: true,
  types: [],
  lib: ["lib.es2024.d.ts", "lib.dom.d.ts"],
  skipLibCheck: true,
  skipDefaultLibCheck: true,
};

function walkSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkSourceFiles(full, out);
    else if (
      entry.isFile() &&
      /\.tsx?$/u.test(entry.name) &&
      !/\.(?:test|d)\.tsx?$/u.test(entry.name)
    ) {
      out.push(full);
    }
  }
  return out;
}

function loadWorkspaceExports(): WorkspaceExports {
  const exact = new Map<string, string>();
  const patterns: WorkspaceExportRule[] = [];
  const registerDir = (dir: string) => {
    const manifestPath = path.join(dir, "package.json");
    if (!existsSync(manifestPath)) return;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      name?: string;
      main?: string;
      exports?: Record<string, unknown>;
    };
    if (!manifest.name?.startsWith("@opensteer/")) return;
    if (manifest.exports && typeof manifest.exports === "object") {
      for (const [subpath, target] of Object.entries(manifest.exports)) {
        if (typeof target !== "string") continue;
        const spec =
          subpath === "." ? manifest.name : `${manifest.name}/${subpath.replace(/^\.\//u, "")}`;
        const star = spec.indexOf("*");
        const targetStar = target.indexOf("*");
        if (star === -1 && targetStar === -1) {
          exact.set(spec, path.resolve(dir, target));
        } else if (star !== -1 && targetStar !== -1) {
          const rawPrefix = target.slice(0, targetStar);
          const resolvedPrefix = path.resolve(dir, rawPrefix);
          const targetPrefix =
            rawPrefix.endsWith("/") && !resolvedPrefix.endsWith(path.sep)
              ? `${resolvedPrefix}${path.sep}`
              : resolvedPrefix;
          patterns.push({
            prefix: spec.slice(0, star),
            suffix: spec.slice(star + 1),
            targetPrefix,
            targetSuffix: target.slice(targetStar + 1),
          });
        }
      }
    } else if (typeof manifest.main === "string") {
      exact.set(manifest.name, path.resolve(dir, manifest.main));
    }
  };
  const packagesDir = path.join(root, "packages");
  for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(packagesDir, entry.name);
    registerDir(dir);
    if (entry.name === "plugin-engine") {
      for (const sub of readdirSync(dir, { withFileTypes: true })) {
        if (sub.isDirectory()) registerDir(path.join(dir, sub.name));
      }
    }
  }
  return { exact, patterns };
}

function resolveWorkspaceTarget(spec: string, exportsMap: WorkspaceExports): string | undefined {
  const direct = exportsMap.exact.get(spec);
  if (direct) return direct;
  for (const rule of exportsMap.patterns) {
    if (
      spec.startsWith(rule.prefix) &&
      spec.endsWith(rule.suffix) &&
      spec.length >= rule.prefix.length + rule.suffix.length
    ) {
      return `${rule.targetPrefix}${spec.slice(rule.prefix.length, spec.length - rule.suffix.length)}${rule.targetSuffix}`;
    }
  }
  return undefined;
}

const relativePath = (fileName: string) => path.relative(root, fileName).split(path.sep).join("/");
const isAnyType = (type: ts.Type) => (type.flags & ts.TypeFlags.Any) !== 0;
const isNullishOrNever = (type: ts.Type) =>
  (type.flags &
    (ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Void | ts.TypeFlags.Never)) !==
  0;
const isOwnSpecifier = (spec: string) => spec.startsWith(".") || spec.startsWith("@opensteer/");
const isExternalSpecifier = (spec: string) => !isOwnSpecifier(spec) && spec !== "react";

function memberName(node: ts.Node, source: ts.SourceFile): string | undefined {
  if (!("name" in node) || !node.name) return undefined;
  const name = node.name as ts.PropertyName;
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteralLike(name)) {
    return name.text;
  }
  return name.getText(source);
}

function unwrapExpression(expr: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(expr)) expr = expr.expression;
  return expr;
}

function unwrapTypeCasts(expr: ts.Expression): ts.Expression {
  while (
    ts.isParenthesizedExpression(expr) ||
    ts.isAsExpression(expr) ||
    ts.isTypeAssertionExpression(expr) ||
    ts.isSatisfiesExpression(expr) ||
    ts.isNonNullExpression(expr)
  ) {
    expr = expr.expression;
  }
  return expr;
}

function calleeNameOf(expr: ts.Expression): string | undefined {
  const unwrapped = unwrapTypeCasts(expr);
  if (ts.isPropertyAccessExpression(unwrapped)) return unwrapped.name.text;
  if (ts.isIdentifier(unwrapped)) return unwrapped.text;
  if (
    ts.isElementAccessExpression(unwrapped) &&
    ts.isStringLiteralLike(unwrapped.argumentExpression)
  ) {
    return unwrapped.argumentExpression.text;
  }
  return undefined;
}

function externalImportOfDeclaration(decl: ts.Declaration): boolean {
  for (let node: ts.Node | undefined = decl; node && !ts.isSourceFile(node); node = node.parent) {
    if (ts.isImportDeclaration(node)) {
      return (
        ts.isStringLiteral(node.moduleSpecifier) && isExternalSpecifier(node.moduleSpecifier.text)
      );
    }
  }
  return false;
}

function fileHasOwnImportOrDynamic(source: ts.SourceFile): boolean {
  for (const stmt of source.statements) {
    if (
      (ts.isImportDeclaration(stmt) || ts.isExportDeclaration(stmt)) &&
      stmt.moduleSpecifier &&
      ts.isStringLiteral(stmt.moduleSpecifier) &&
      isOwnSpecifier(stmt.moduleSpecifier.text)
    ) {
      return true;
    }
  }
  let hasDynamic = false;
  const walk = (node: ts.Node) => {
    if (hasDynamic) return;
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      hasDynamic = true;
      return;
    }
    ts.forEachChild(node, walk);
  };
  walk(source);
  return hasDynamic;
}

function collectTargets(program: ts.Program, checker: ts.TypeChecker) {
  const targetDecls = new Map<ts.Node, string>();
  const foundTargets = new Set<string>();
  const outboxTypeSymbols = new Set<ts.Symbol>();
  let outboxStorageType: ts.Type | undefined;
  let outboxScopeType: ts.Type | undefined;

  const record = (node: ts.Node, file: string, name: string) => {
    targetDecls.set(node, name);
    if (
      (ts.isVariableDeclaration(node) ||
        ts.isPropertyDeclaration(node) ||
        ts.isPropertyAssignment(node)) &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
    ) {
      targetDecls.set(node.initializer, name);
    }
    foundTargets.add(`${file} ${name}`);
  };

  const outboxSource = program.getSourceFile(path.join(root, outbox));
  const outboxTypes = new Set([
    "MessageOutboxStorage",
    "MessageOutboxScope",
    "MessageOutboxReview",
    "ClearedOutboxMessage",
  ]);
  for (const stmt of outboxSource?.statements ?? []) {
    if (
      !(ts.isTypeAliasDeclaration(stmt) || ts.isInterfaceDeclaration(stmt)) ||
      !outboxTypes.has(stmt.name.text)
    ) {
      continue;
    }
    const symbol = checker.getSymbolAtLocation(stmt.name);
    if (symbol) {
      outboxTypeSymbols.add(symbol);
      if (stmt.name.text === "MessageOutboxStorage") {
        outboxStorageType = checker.getDeclaredTypeOfSymbol(symbol);
      } else if (stmt.name.text === "MessageOutboxScope") {
        outboxScopeType = checker.getDeclaredTypeOfSymbol(symbol);
      }
    }
    if (ts.isInterfaceDeclaration(stmt) && stmt.name.text === "MessageOutboxStorage") {
      for (const member of stmt.members) {
        const name = memberName(member, outboxSource!);
        if (name && operationSet.has(name)) record(member, outbox, name);
      }
    }
  }

  const storageSource = program.getSourceFile(path.join(root, storage));
  if (storageSource) {
    const walkStorage = (node: ts.Node, inside: boolean) => {
      const now =
        inside ||
        (ts.isFunctionDeclaration(node) && node.name?.text === "createMessageOutboxStorage");
      if (
        now &&
        (ts.isVariableDeclaration(node) ||
          ts.isFunctionDeclaration(node) ||
          ts.isMethodDeclaration(node) ||
          ts.isPropertyAssignment(node))
      ) {
        const name = memberName(node, storageSource);
        if (name && operationSet.has(name)) record(node, storage, name);
      }
      ts.forEachChild(node, (child) => walkStorage(child, now));
    };
    walkStorage(storageSource, false);
  }

  const mobileSource = program.getSourceFile(path.join(root, mobile));
  const mobileWant = new Set(targets.get(mobile));
  for (const stmt of mobileSource?.statements ?? []) {
    if (!ts.isClassDeclaration(stmt) || stmt.name?.text !== "MobileClient") continue;
    for (const member of stmt.members) {
      const name = memberName(member, mobileSource!);
      if (name && mobileWant.has(name)) record(member, mobile, name);
    }
  }

  const phoneSource = program.getSourceFile(path.join(root, phone));
  for (const stmt of phoneSource?.statements ?? []) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === "withUnsent") {
      record(stmt, phone, "withUnsent");
    } else if (
      (ts.isInterfaceDeclaration(stmt) && stmt.name.text === "SignOutClient") ||
      (ts.isTypeAliasDeclaration(stmt) &&
        stmt.name.text === "SignOutClient" &&
        ts.isTypeLiteralNode(stmt.type))
    ) {
      const members = ts.isInterfaceDeclaration(stmt)
        ? stmt.members
        : ts.isTypeLiteralNode(stmt.type)
          ? stmt.type.members
          : [];
      for (const member of members) {
        if (memberName(member, phoneSource!) === "countUnsent") {
          record(member, phone, "countUnsent");
        }
      }
    }
  }

  for (const file of [account, records]) {
    const source = program.getSourceFile(path.join(root, file));
    const want = new Set(targets.get(file));
    for (const stmt of source?.statements ?? []) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name && want.has(stmt.name.text)) {
        record(stmt, file, stmt.name.text);
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          const name = memberName(decl, source!);
          if (name && want.has(name)) record(decl, file, name);
        }
      }
    }
  }

  const missingTargets: string[] = [];
  for (const [file, list] of targets) {
    for (const name of list) {
      if (!foundTargets.has(`${file} ${name}`)) missingTargets.push(`${file} ${name}`);
    }
  }
  if (!outboxStorageType) missingTargets.push(`${outbox} MessageOutboxStorage`);
  if (!outboxScopeType) missingTargets.push(`${outbox} MessageOutboxScope`);

  return { targetDecls, missingTargets, outboxStorageType, outboxScopeType, outboxTypeSymbols };
}

function createBoundaryScanner() {
  let scanned: string[] | undefined;
  let scannedSet: Set<string> | undefined;
  const workspaceExports = loadWorkspaceExports();
  const textCache = new Map<string, string | null>([[reactVirtualPath, reactVirtualTypes]]);
  const statCache = new Map<string, boolean>([[reactVirtualPath, true]]);
  const sourceFileCache = new Map<string, ts.SourceFile>();
  const moduleResolutionCache = new Map<string, ts.ResolvedModuleFull | null>();
  const baseHost = ts.createCompilerHost(compilerOptions);

  const ensureScanned = () => {
    if (!scanned) {
      scanned = scanDirs.flatMap((dir) => walkSourceFiles(path.join(root, dir)));
      scannedSet = new Set(scanned.map((file) => path.resolve(file)));
      for (const file of scanned) {
        if (!textCache.has(file)) textCache.set(file, readFileSync(file, "utf8"));
        statCache.set(file, true);
      }
    }
    return { scanned, scannedSet: scannedSet! };
  };

  function buildProgram(overrides?: ReadonlyMap<string, string>, onlyOverrides = false) {
    const extra = new Map<string, string>();
    for (const [file, content] of overrides ?? []) {
      extra.set(path.isAbsolute(file) ? file : path.join(root, file), content);
    }
    const exists = (file: string): boolean => {
      if (extra.has(file)) return true;
      let present = statCache.get(file);
      if (present === undefined) {
        try {
          present = statSync(file).isFile();
        } catch {
          present = false;
        }
        statCache.set(file, present);
      }
      return present;
    };
    const readCached = (file: string): string | undefined => {
      const virtual = extra.get(file);
      if (virtual !== undefined) return virtual;
      let text = textCache.get(file);
      if (text === undefined) {
        text = exists(file) ? readFileSync(file, "utf8") : null;
        textCache.set(file, text);
      }
      return text === null ? undefined : text;
    };
    const resolveLocal = (base: string): string | undefined => {
      const stripped = base.replace(/\.(?:[cm]?js|jsx)$/u, "");
      for (const candidate of [
        base,
        `${stripped}.ts`,
        `${stripped}.tsx`,
        `${stripped}.d.ts`,
        path.join(stripped, "index.ts"),
        path.join(stripped, "index.tsx"),
        path.join(stripped, "index.d.ts"),
      ]) {
        if (exists(candidate)) return candidate;
      }
      return undefined;
    };
    const host: ts.CompilerHost = {
      ...baseHost,
      fileExists: (file) => (file.startsWith(root) ? exists(file) : baseHost.fileExists(file)),
      readFile: (file) => (file.startsWith(root) ? readCached(file) : baseHost.readFile(file)),
      getSourceFile(fileName, languageVersion) {
        const virtual = extra.get(fileName);
        if (virtual !== undefined) {
          return ts.createSourceFile(fileName, virtual, languageVersion, false);
        }
        const cached = sourceFileCache.get(fileName);
        if (cached) return cached;
        const text = fileName.startsWith(root) ? readCached(fileName) : baseHost.readFile(fileName);
        if (text === undefined) return undefined;
        const parsed = ts.createSourceFile(fileName, text, languageVersion, false);
        sourceFileCache.set(fileName, parsed);
        return parsed;
      },
      resolveModuleNameLiterals(literals, containingFile) {
        const canCache = extra.size === 0;
        return literals.map((literal) => {
          const spec = literal.text;
          const cacheKey = `${containingFile}\0${spec}`;
          if (canCache) {
            const cached = moduleResolutionCache.get(cacheKey);
            if (cached !== undefined) return { resolvedModule: cached ?? undefined };
          }
          let hit: string | undefined;
          if (spec === "react") {
            hit = reactVirtualPath;
          } else if (spec.startsWith(".")) {
            hit = resolveLocal(path.resolve(path.dirname(containingFile), spec));
          } else if (spec.startsWith("@opensteer/")) {
            const mapped = resolveWorkspaceTarget(spec, workspaceExports);
            if (mapped) hit = resolveLocal(mapped);
          }
          if (!hit) {
            if (canCache) moduleResolutionCache.set(cacheKey, null);
            return { resolvedModule: undefined };
          }
          const resolved: ts.ResolvedModuleFull = {
            resolvedFileName: hit,
            extension: hit.endsWith(".tsx")
              ? ts.Extension.Tsx
              : hit.endsWith(".d.ts")
                ? ts.Extension.Dts
                : ts.Extension.Ts,
            isExternalLibraryImport: false,
          };
          if (canCache) moduleResolutionCache.set(cacheKey, resolved);
          return { resolvedModule: resolved };
        });
      },
    };
    const overridePaths = new Set(extra.keys());
    if (onlyOverrides) {
      const rootFiles = [...new Set([...targetFullPaths, ...overridePaths])];
      return {
        program: ts.createProgram(rootFiles, compilerOptions, host),
        overridePaths,
        scannedSet: undefined,
      };
    }
    const repo = ensureScanned();
    const rootFiles =
      extra.size > 0 ? [...new Set([...repo.scanned, ...overridePaths])] : repo.scanned;
    return {
      program: ts.createProgram(rootFiles, compilerOptions, host),
      overridePaths,
      scannedSet: repo.scannedSet,
    };
  }

  function scan(
    overrides?: ReadonlyMap<string, string>,
    options?: { readonly onlyOverrides?: boolean },
  ): ScanResult {
    const onlyOverrides = options?.onlyOverrides === true;
    const { program, overridePaths, scannedSet: fullSet } = buildProgram(overrides, onlyOverrides);
    const checker = program.getTypeChecker();
    const { targetDecls, missingTargets, outboxStorageType, outboxScopeType, outboxTypeSymbols } =
      collectTargets(program, checker);

    const fitsOutboxStorage = (type: ts.Type): boolean => {
      if (!outboxStorageType) return false;
      for (const raw of type.isUnion() ? type.types : [type]) {
        const part = checker.getBaseConstraintOfType(raw) ?? raw;
        if (!isAnyType(part) && !isNullishOrNever(part)) {
          if (checker.isTypeAssignableTo(part, outboxStorageType)) return true;
        }
      }
      return false;
    };

    const collectCallSignatures = (type: ts.Type): ts.Signature[] => {
      const signatures: ts.Signature[] = [];
      for (const raw of type.isUnion() ? type.types : [type]) {
        const part = checker.getBaseConstraintOfType(raw) ?? raw;
        if (!isNullishOrNever(part)) signatures.push(...part.getCallSignatures());
      }
      return signatures;
    };

    const mentionsOutboxType = (type: ts.Type, seen = new Set<ts.Type>()): boolean => {
      if (seen.has(type)) return false;
      seen.add(type);
      if (type.symbol && outboxTypeSymbols.has(type.symbol)) return true;
      if (type.aliasSymbol && outboxTypeSymbols.has(type.aliasSymbol)) return true;
      if (type.isUnionOrIntersection()) {
        return type.types.some((sub) => mentionsOutboxType(sub, seen));
      }
      if (
        (type.flags & ts.TypeFlags.Object) !== 0 &&
        ((type as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference) !== 0
      ) {
        const ref = type as ts.TypeReference;
        if (ref.target !== ref && mentionsOutboxType(ref.target, seen)) return true;
        if (checker.getTypeArguments(ref).some((arg) => mentionsOutboxType(arg, seen))) return true;
      }
      return type.aliasTypeArguments?.some((arg) => mentionsOutboxType(arg, seen)) ?? false;
    };

    const signatureFitsOutbox = (sig: ts.Signature): boolean => {
      for (const param of sig.parameters) {
        const decl = param.valueDeclaration ?? sig.declaration;
        if (!decl) continue;
        const paramType = checker.getTypeOfSymbolAtLocation(param, decl);
        if (mentionsOutboxType(paramType)) return true;
        if (outboxScopeType && !isAnyType(paramType) && !isNullishOrNever(paramType)) {
          const nonNull = checker.getNonNullableType(paramType);
          if (
            !isAnyType(nonNull) &&
            !isNullishOrNever(nonNull) &&
            checker.isTypeAssignableTo(nonNull, outboxScopeType)
          ) {
            return true;
          }
        }
      }
      return mentionsOutboxType(sig.getReturnType());
    };

    const typeNodeUsesExternalImport = (typeNode: ts.TypeNode | undefined): boolean => {
      if (!typeNode) return false;
      let hit = false;
      const walkType = (node: ts.Node) => {
        if (hit) return;
        if (ts.isTypeReferenceNode(node)) {
          let name: ts.EntityName = node.typeName;
          while (ts.isQualifiedName(name)) name = name.left;
          if (checker.getSymbolAtLocation(name)?.declarations?.some(externalImportOfDeclaration)) {
            hit = true;
            return;
          }
        }
        ts.forEachChild(node, walkType);
      };
      walkType(typeNode);
      return hit;
    };

    // True when an `any`-typed receiver traces back to an unresolved external npm import
    // (never explicit `as any` / `<any>` casts, local `any`, or dynamic `import(expr)`).
    const originatesFromExternalImport = (
      expr: ts.Expression,
      seen = new Set<ts.Symbol>(),
    ): boolean => {
      let current = expr;
      while (true) {
        if (
          ts.isParenthesizedExpression(current) ||
          ts.isNonNullExpression(current) ||
          ts.isSatisfiesExpression(current) ||
          ts.isAwaitExpression(current) ||
          ts.isPropertyAccessExpression(current) ||
          ts.isElementAccessExpression(current)
        ) {
          current = current.expression;
        } else if (ts.isAsExpression(current) || ts.isTypeAssertionExpression(current)) {
          return typeNodeUsesExternalImport(current.type);
        } else if (ts.isCallExpression(current)) {
          if (current.expression.kind === ts.SyntaxKind.ImportKeyword) return false;
          if (current.typeArguments?.some(typeNodeUsesExternalImport)) return true;
          current = current.expression;
        } else {
          break;
        }
      }
      if (!ts.isIdentifier(current)) return false;
      const sym = checker.getSymbolAtLocation(current);
      if (!sym || seen.has(sym)) return false;
      seen.add(sym);
      const decls = sym.declarations ?? [];
      if (decls.some(externalImportOfDeclaration)) return true;
      return decls.some((decl) => {
        const owner = ts.isBindingElement(decl) ? decl.parent.parent : decl;
        return (
          ((ts.isVariableDeclaration(owner) ||
            ts.isParameter(owner) ||
            ts.isPropertyDeclaration(owner)) &&
            typeNodeUsesExternalImport(owner.type)) ||
          (ts.isVariableDeclaration(owner) &&
            owner.initializer !== undefined &&
            originatesFromExternalImport(owner.initializer, seen))
        );
      });
    };

    const filesToWalk = program.getSourceFiles().filter((source) => {
      if (source.isDeclarationFile) return false;
      const full = path.resolve(source.fileName);
      return onlyOverrides
        ? overridePaths.has(full)
        : (fullSet?.has(full) ?? false) || overridePaths.has(full);
    });

    const aliasedPropNames = new Set<string>();
    for (const source of filesToWalk) {
      const walkProps = (node: ts.Node) => {
        if ((ts.isPropertyAssignment(node) || ts.isPropertyDeclaration(node)) && node.initializer) {
          const targetName = calleeNameOf(node.initializer);
          const unwrapped = unwrapTypeCasts(node.initializer);
          const isRef =
            (targetName !== undefined && helpers.has(targetName)) ||
            (ts.isIdentifier(unwrapped) &&
              (() => {
                const sym = checker.getSymbolAtLocation(unwrapped);
                const resolved =
                  sym && (sym.flags & ts.SymbolFlags.Alias) !== 0
                    ? checker.getAliasedSymbol(sym)
                    : sym;
                const decl = resolved?.valueDeclaration ?? resolved?.declarations?.[0];
                return !!decl && targetDecls.has(decl);
              })());
          if (isRef) {
            const name = memberName(node, source);
            if (name) aliasedPropNames.add(name);
          }
        }
        ts.forEachChild(node, walkProps);
      };
      walkProps(source);
    }

    const found: string[] = [];
    const unresolved: string[] = [];

    for (const source of filesToWalk) {
      const file = relativePath(source.fileName);
      const hasOwnImport = fileHasOwnImportOrDynamic(source);

      const inspectTarget = (
        callee: ts.Expression,
        callNode: ts.CallExpression,
        owner: string,
        isFnMethod: boolean,
      ) => {
        const calleeName = calleeNameOf(callee);
        let shouldInspect =
          (calleeName !== undefined && names.has(calleeName)) ||
          isFnMethod ||
          ts.isElementAccessExpression(callee) ||
          (ts.isPropertyAccessExpression(callee) && aliasedPropNames.has(callee.name.text));
        if (!shouldInspect && ts.isIdentifier(callee)) {
          const sym = checker.getSymbolAtLocation(callee);
          const resolved =
            sym && (sym.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(sym) : sym;
          const decl = resolved?.valueDeclaration ?? resolved?.declarations?.[0];
          shouldInspect =
            decl !== undefined &&
            (targetDecls.has(decl) ||
              ts.isBindingElement(decl) ||
              (ts.isVariableDeclaration(decl) &&
                (!decl.initializer ||
                  (!ts.isArrowFunction(decl.initializer) &&
                    !ts.isFunctionExpression(decl.initializer)))) ||
              (ts.isParameter(decl) &&
                decl.type !== undefined &&
                !ts.isFunctionTypeNode(decl.type)));
        } else if (!shouldInspect && !ts.isPropertyAccessExpression(callee)) {
          shouldInspect = true;
        }
        if (!shouldInspect) return;

        const calleeType = checker.getTypeAtLocation(callee);
        const sigs = collectCallSignatures(calleeType);
        const lineOf = () =>
          source.getLineAndCharacterOfPosition(callNode.getStart(source)).line + 1;
        let matched: string | undefined;

        for (const sig of sigs) {
          const hit =
            sig.declaration && !ts.isJSDocSignature(sig.declaration)
              ? targetDecls.get(sig.declaration)
              : undefined;
          if (hit) {
            matched = hit;
            break;
          }
        }

        if (!matched && calleeName && helpers.has(calleeName)) {
          if (isAnyType(calleeType) || sigs.every((sig) => !sig.declaration)) {
            unresolved.push(`${file}:${lineOf()} ${owner} ${calleeName}`);
          } else {
            matched = calleeName;
          }
        }

        if (!matched && calleeName && operationSet.has(calleeName)) {
          if (isAnyType(calleeType) || sigs.every((sig) => !sig.declaration)) {
            const receiver =
              ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)
                ? callee.expression
                : callee;
            if (hasOwnImport && !originatesFromExternalImport(receiver)) {
              unresolved.push(`${file}:${lineOf()} ${owner} ${calleeName}`);
            }
          } else {
            const unwrapped = unwrapTypeCasts(callee);
            const fromReceiver =
              (ts.isPropertyAccessExpression(unwrapped) ||
                ts.isElementAccessExpression(unwrapped)) &&
              fitsOutboxStorage(checker.getTypeAtLocation(unwrapped.expression));
            const fromSig = sigs.some(
              (sig) =>
                sig.declaration &&
                !ts.isJSDocSignature(sig.declaration) &&
                signatureFitsOutbox(sig),
            );
            let fromBinding = false;
            if (!fromReceiver && !fromSig && ts.isIdentifier(unwrapped)) {
              const sym = checker.getSymbolAtLocation(unwrapped);
              const decl = sym?.valueDeclaration ?? sym?.declarations?.[0];
              if (decl && ts.isBindingElement(decl) && ts.isObjectBindingPattern(decl.parent)) {
                const container = decl.parent.parent;
                fromBinding =
                  (ts.isVariableDeclaration(container) || ts.isParameter(container)) &&
                  fitsOutboxStorage(checker.getTypeAtLocation(container.name));
              }
            }
            if (fromReceiver || fromSig || fromBinding) matched = calleeName;
          }
        }

        if (
          !matched &&
          ts.isElementAccessExpression(callee) &&
          !ts.isStringLiteralLike(callee.argumentExpression) &&
          fitsOutboxStorage(checker.getTypeAtLocation(callee.expression))
        ) {
          const keyType = checker.getTypeAtLocation(callee.argumentExpression);
          if (!(keyType.isStringLiteral() && safeOutboxMembers.has(keyType.value))) {
            unresolved.push(`${file}:${lineOf()} ${owner} [dynamic]`);
          }
        }

        if (matched) found.push(`${file} ${owner} ${matched}`);
      };

      const visit = (node: ts.Node, owner: string) => {
        if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name) {
          owner = node.name.getText(source);
        }
        if (ts.isCallExpression(node)) {
          const rawCallee = unwrapExpression(node.expression);
          const isFnMethod =
            ts.isPropertyAccessExpression(rawCallee) &&
            (rawCallee.name.text === "call" ||
              rawCallee.name.text === "apply" ||
              rawCallee.name.text === "bind");
          inspectTarget(
            isFnMethod ? unwrapExpression(rawCallee.expression) : rawCallee,
            node,
            owner,
            isFnMethod,
          );
          if (
            ts.isPropertyAccessExpression(rawCallee) &&
            promiseCallbacks.has(rawCallee.name.text)
          ) {
            for (const arg of node.arguments) {
              const unwrappedArg = unwrapExpression(arg);
              if (
                !ts.isArrowFunction(unwrappedArg) &&
                !ts.isFunctionExpression(unwrappedArg) &&
                !ts.isCallExpression(unwrappedArg)
              ) {
                inspectTarget(unwrappedArg, node, owner, false);
              }
            }
          }
        }
        ts.forEachChild(node, (child) => visit(child, owner));
      };
      visit(source, "module");
    }

    return { found, unresolved, missingTargets };
  }

  return { scan };
}

const scanner = createBoundaryScanner();

it("takes a fresh reading of waiting messages only for a change of account or ownership", () => {
  const result = scanner.scan();
  expect(result.missingTargets).toEqual([]);
  expect(result.unresolved).toEqual([]);
  expect(result.found.sort()).toEqual(allowed.sort());
  // oxlint-disable-next-line opensteer/no-unit-test-timeout -- Typechecks repository sources, which can exceed 5s on a busy machine.
}, 30_000);

describe("outbox boundary guard coverage", () => {
  const scanOne = (file: string, code: string) =>
    scanner.scan(new Map([[file, code]]), { onlyOverrides: true });

  it("catches callers through intermediate contexts, wildcard barrels, and renamed re-exports", () => {
    const mobileCaller = "apps/mobile/src/screens/synthetic-context-caller.tsx";
    const barrel = "apps/web/src/components/places/synthetic-barrel.ts";
    const webCaller = "apps/web/src/components/places/synthetic-barrel-caller.ts";
    const renamedCaller = "apps/web/src/components/places/synthetic-renamed-caller.ts";
    const result = scanner.scan(
      new Map([
        [
          mobileCaller,
          `import { useMobileClient } from "../ui/mobile-client-context.js";
export async function checkScreen() { await useMobileClient().countUnsent(null); }`,
        ],
        [
          barrel,
          `export * from "./place-account.js";
export { clearLocalDraftsAndSetup as wipeAll } from "./place-account.js";`,
        ],
        [
          webCaller,
          `import { clearLocalDraftsAndSetup } from "./synthetic-barrel.js";
export async function fromWildcard() { await clearLocalDraftsAndSetup(null); }`,
        ],
        [
          renamedCaller,
          `import { wipeAll } from "./synthetic-barrel.js";
export async function fromRenamed() { await wipeAll(null); }`,
        ],
      ]),
      { onlyOverrides: true },
    );
    expect(result.unresolved).toEqual([]);
    expect(result.found.sort()).toEqual([
      `${mobileCaller} checkScreen countUnsent`,
      `${webCaller} fromWildcard clearLocalDraftsAndSetup`,
      `${renamedCaller} fromRenamed clearLocalDraftsAndSetup`,
    ]);
  });

  it("catches callers through React hooks, Promise continuations, and ES2024 built-ins", () => {
    const file = "apps/web/src/components/places/synthetic-hooks-and-es.tsx";
    const result = scanOne(
      file,
      `import { useCallback, useEffectEvent, useMemo, useRef } from "react";
import { createMessageOutboxStorage, type MessageOutboxReview, type MessageOutboxStorage } from "@opensteer/client/host";
import { browserMessageRecords } from "../../host/message-outbox-records.js";
import { clearLocalDraftsAndSetup } from "./place-account.js";

export async function hookCallers(review: MessageOutboxReview | null) {
  const storage = useMemo(() => createMessageOutboxStorage(browserMessageRecords()), []);
  await storage.review?.({ except: new Set() });
  const ref = useRef<MessageOutboxStorage | null>(null);
  await ref.current?.clear?.({ except: new Set() }, review);
  await useCallback(clearLocalDraftsAndSetup, [])(null);
  await useEffectEvent(clearLocalDraftsAndSetup)(null);
  await Promise.resolve(review).then(clearLocalDraftsAndSetup);
}

export async function builtinCallers(review: MessageOutboxReview | null) {
  const records = browserMessageRecords();
  await (await Promise.resolve(createMessageOutboxStorage(records))).review?.({ except: new Set() });
  const map = new Map<string, MessageOutboxStorage>();
  await map.get("main")?.clear?.({ except: new Set() }, review);
  const list: MessageOutboxStorage[] = [createMessageOutboxStorage(records)];
  await list.find(Boolean)?.review?.({ except: new Set() });
}`,
    );
    expect(result.unresolved).toEqual([]);
    expect(result.found.sort()).toEqual([
      `${file} builtinCallers clear`,
      `${file} builtinCallers review`,
      `${file} builtinCallers review`,
      `${file} hookCallers clear`,
      `${file} hookCallers clearLocalDraftsAndSetup`,
      `${file} hookCallers clearLocalDraftsAndSetup`,
      `${file} hookCallers clearLocalDraftsAndSetup`,
      `${file} hookCallers review`,
    ]);
  });

  it("catches custom implementations and structural subsets of MessageOutboxStorage", () => {
    const file = "apps/web/src/host/synthetic-custom-storage.ts";
    const result = scanOne(
      file,
      `import type { ClearedOutboxMessage, ClientScope, MessageOutboxReview, MessageOutboxScope, MessageOutboxStorage, StoredMessage } from "@opensteer/client/host";
const base = {
  load: async (_s: ClientScope): Promise<readonly StoredMessage[]> => [],
  put: async (): Promise<StoredMessage | null> => null,
  replace: async (): Promise<boolean> => false,
  claim: async (): Promise<null> => null,
  remove: async (): Promise<void> => {},
};
class CustomOutboxStorage implements MessageOutboxStorage {
  load = base.load; put = base.put; replace = base.replace; claim = base.claim; remove = base.remove;
  async count(_scope: MessageOutboxScope): Promise<number> { return 0; }
  async review(_scope: MessageOutboxScope): Promise<MessageOutboxReview> { return { messages: 0, unreadable: 0, selected: new Map() }; }
  async clear(_scope: MessageOutboxScope, _reviewed?: MessageOutboxReview | null): Promise<readonly ClearedOutboxMessage[]> { return []; }
}
const makeSatisfies = () => ({
  ...base,
  async clear(_scope: MessageOutboxScope, _reviewed?: MessageOutboxReview | null): Promise<readonly ClearedOutboxMessage[]> { return []; },
}) satisfies MessageOutboxStorage;
type OutboxReader = { review?(scope: MessageOutboxScope): Promise<MessageOutboxReview> };
export async function runCustom(reader: OutboxReader) {
  const custom = new CustomOutboxStorage();
  await custom.review({ except: new Set() });
  await custom.count({ except: new Set() });
  const { clear } = custom;
  await clear({ except: new Set() }, null);
  await makeSatisfies().clear({ except: new Set() }, null);
  await reader.review?.({ except: new Set() });
}`,
    );
    expect(result.unresolved).toEqual([]);
    expect(result.found.sort()).toEqual([
      `${file} runCustom clear`,
      `${file} runCustom clear`,
      `${file} runCustom count`,
      `${file} runCustom review`,
      `${file} runCustom review`,
    ]);
  });

  it("catches destructuring, computed access, comments, function objects, unions, parameters, and call/apply/bind", () => {
    const helperFile = "apps/web/src/host/synthetic-storage-handle.ts";
    const callerFile = "apps/web/src/host/synthetic-destructured-caller.ts";
    const result = scanner.scan(
      new Map([
        [
          helperFile,
          `import { createMessageOutboxStorage } from "@opensteer/client/host";
import { browserMessageRecords } from "./message-outbox-records.js";
export const openStorage = () => createMessageOutboxStorage(browserMessageRecords());`,
        ],
        [
          callerFile,
          `import { openStorage } from "./synthetic-storage-handle.js";
import { clearLocalDraftsAndSetup } from "../components/places/place-account.js";
export async function destructuredOnly() {
  const { review } = openStorage();
  await review?.({ except: new Set() });
}
export async function templateAndComment(op: "review" | "clear") {
  const handle = openStorage();
  await handle[\`review\`]?.({ except: new Set() });
  await handle./* note */count?.({ except: new Set() });
  await handle[op]?.({ except: new Set() });
}
export async function indirectCallers(cond: boolean, fn: typeof clearLocalDraftsAndSetup) {
  const ops = { run: clearLocalDraftsAndSetup };
  await ops.run(null);
  await clearLocalDraftsAndSetup.call(undefined, null);
  await clearLocalDraftsAndSetup.apply(undefined, [null]);
  const bound = clearLocalDraftsAndSetup.bind(undefined);
  await bound(null);
  const maybe = cond ? async () => undefined : clearLocalDraftsAndSetup;
  await maybe(null);
  await fn(null);
}`,
        ],
      ]),
      { onlyOverrides: true },
    );
    expect(result.unresolved).toEqual([]);
    expect(result.found.sort()).toEqual([
      `${callerFile} destructuredOnly review`,
      `${callerFile} indirectCallers clearLocalDraftsAndSetup`,
      `${callerFile} indirectCallers clearLocalDraftsAndSetup`,
      `${callerFile} indirectCallers clearLocalDraftsAndSetup`,
      `${callerFile} indirectCallers clearLocalDraftsAndSetup`,
      `${callerFile} indirectCallers clearLocalDraftsAndSetup`,
      `${callerFile} indirectCallers clearLocalDraftsAndSetup`,
      `${callerFile} indirectCallers clearLocalDraftsAndSetup`,
      `${callerFile} templateAndComment count`,
      `${callerFile} templateAndComment review`,
      `${callerFile} templateAndComment review`,
    ]);
  });

  it("flags unresolved any-typed target calls and dynamic outbox indexing with their locations", () => {
    const file = "apps/web/src/components/places/synthetic-unresolved.ts";
    const result = scanOne(
      file,
      `import type { MessageOutboxStorage } from "@opensteer/client/host";
export async function dynamicCalls(
  modPath: string,
  storage: MessageOutboxStorage & Record<string, ((...args: unknown[]) => unknown) | undefined>,
  op: string,
) {
  const mod = await import(modPath);
  await mod.clearLocalDraftsAndSetup(null);
  await (storage as any).review?.({ except: new Set() });
  await storage[op]?.({ except: new Set() });
}`,
    );
    expect(result.unresolved).toEqual([
      `${file}:8 dynamicCalls clearLocalDraftsAndSetup`,
      `${file}:9 dynamicCalls review`,
      `${file}:10 dynamicCalls [dynamic]`,
    ]);
  });

  it("fails when a zero-caller target declaration is renamed or removed", () => {
    const originalOutbox = readFileSync(path.join(root, outbox), "utf8");
    const renamedOutbox = originalOutbox.replace(
      "count?(scope: MessageOutboxScope)",
      "total?(scope: MessageOutboxScope)",
    );
    expect(renamedOutbox).not.toBe(originalOutbox);
    expect(scanOne(outbox, renamedOutbox).missingTargets).toContain(`${outbox} count`);

    const originalMobile = readFileSync(path.join(root, mobile), "utf8");
    const renamedMobile = originalMobile.replace(
      "async countUnsent(",
      "async countPendingMessages(",
    );
    expect(renamedMobile).not.toBe(originalMobile);
    expect(scanOne(mobile, renamedMobile).missingTargets).toContain(`${mobile} countUnsent`);
  });

  it("ignores unrelated review, clear, and count calls without false alarms", () => {
    const file = "apps/web/src/components/places/synthetic-unrelated.tsx";
    const externalOnly = "apps/desktop/src/synthetic-external-only.ts";
    const result = scanner.scan(
      new Map([
        [
          file,
          `import { Children, createContext, use, useRef, useState, type RefObject } from "react";
import { clipboard } from "electron";
import type { TextInput } from "react-native";
import { browserMessageRecords } from "../../host/message-outbox-records.js";
class LocalCache { clear() {} review(_input: { title: string }) {} count(_n: number) { return 0; } }
const CacheContext = createContext(new LocalCache());
export function unrelated(children: unknown, mapRef: RefObject<Map<string, string>>, input: TextInput) {
  void browserMessageRecords;
  const cache = new LocalCache();
  cache.clear();
  cache.review({ title: "ok" });
  cache.count(1);
  use(CacheContext).clear();
  mapRef.current.clear();
  useRef<TextInput | null>(null).current?.clear();
  const [textInput] = useState<TextInput | null>(null);
  textInput?.clear();
  input.clear();
  const { clear } = clipboard;
  clear();
  clipboard.clear();
  localStorage.clear();
  sessionStorage.clear();
  new Map<string, number>().clear();
  return Children.count(children);
}`,
        ],
        [
          externalOnly,
          `import { clipboard } from "electron";
export function clearClipboard(unknownThing: any) { clipboard.clear(); unknownThing.clear(); }`,
        ],
      ]),
      { onlyOverrides: true },
    );
    expect(result.missingTargets).toEqual([]);
    expect(result.unresolved).toEqual([]);
    expect(result.found).toEqual([]);
  });
});
