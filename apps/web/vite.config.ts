import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadEnv, type Rollup } from "vite";
import { defineConfig } from "vitest/config";
import { interfaceStamp, interfaceStampPath } from "../../scripts/interface-stamp.mjs";
import { resolveWebPort } from "./src/development/dev-server-port.js";
import {
  localHostProxyRoutes,
  localWebBindAddress,
  redirectUnclaimedLocalHost,
  rejectSupervisorOnlyRoutes,
} from "./src/development/dev-server-boundary.js";
import { withStartPicture } from "./src/start-picture.js";

const repositoryRoot = resolve(import.meta.dirname, "../..");
const startWatch = readFileSync(resolve(import.meta.dirname, "src/start-watch.js"), "utf8");
/** Named by its content, so a browser that opened any earlier release already has it. */
const startWatchPath = `assets/start-watch-${createHash("sha256").update(startWatch).digest("hex").slice(0, 8)}.js`;

/** The scripts a browser window needs beyond `main.tsx`: the app, its Host client, their imports. */
function appFiles(bundle: Rollup.OutputBundle): string[] {
  const files = new Set<string>();
  const add = (file: string) => {
    const chunk = bundle[file];
    if (chunk?.type !== "chunk" || files.has(file)) return;
    files.add(file);
    chunk.imports.forEach(add);
  };
  const wanted = /\/apps\/web\/src\/(?:app\.tsx|host\/browser-host-client\.ts)$/u;
  for (const chunk of Object.values(bundle))
    if (chunk.type === "chunk" && chunk.moduleIds.some((id) => wanted.test(id)))
      add(chunk.fileName);
  return [...files];
}

export default defineConfig(({ mode }) => {
  const fileEnvironment = loadEnv(mode, repositoryRoot, "OPENSTEER_WEB_");
  const port = resolveWebPort(process.env.OPENSTEER_WEB_PORT ?? fileEnvironment.OPENSTEER_WEB_PORT);
  const publicOrigin = new URL(
    process.env.OPENSTEER_CANONICAL_ORIGIN?.trim() || "http://localhost:43100",
  );
  const installLocalBoundary = (server: {
    middlewares: {
      use: (
        middleware: (
          request: Parameters<typeof redirectUnclaimedLocalHost>[0],
          response: Parameters<typeof redirectUnclaimedLocalHost>[1],
          next: Parameters<typeof redirectUnclaimedLocalHost>[2],
        ) => void,
      ) => void;
    };
  }) => {
    server.middlewares.use((request, response, next) => {
      void redirectUnclaimedLocalHost(request, response, next, { publicOrigin });
    });
    server.middlewares.use(rejectSupervisorOnlyRoutes);
  };
  return {
    build: {
      // Integration pictures have their own content names. Home needs none of the gallery.
      assetsInlineLimit: (file) => (file.includes("/assets/integrations/") ? false : undefined),
      rollupOptions: {
        output: {
          codeSplitting: {
            groups: [
              // Group by the windows that use them. A change to the editor should not
              // invalidate React, or make a menu bar popup import a text editor.
              {
                name: "react",
                test: /\/node_modules\/(?:react|react-dom|scheduler|use-sync-external-store)\//u,
              },
              { name: "editor", test: /\/node_modules\/(?:@tiptap|prosemirror-[^/]+)\//u },
              { name: "vendor", test: /\/node_modules\/(?:zod|@noble|tldts)\//u },
            ],
          },
        },
        input: {
          main: resolve(import.meta.dirname, "index.html"),
          glass: resolve(import.meta.dirname, "glass.html"),
          autofill: resolve(import.meta.dirname, "autofill.html"),
          "menu-bar": resolve(import.meta.dirname, "menu-bar.html"),
        },
      },
      sourcemap: true,
      target: "es2022",
    },
    envDir: repositoryRoot,
    define: {
      "import.meta.env.OPENSTEER_IMAGE_REGISTRY": JSON.stringify(
        process.env.OPENSTEER_IMAGE_REGISTRY ?? "",
      ),
      "import.meta.env.OPENSTEER_RUNNER_ARTIFACT_BASE_URL": JSON.stringify(
        process.env.OPENSTEER_RUNNER_ARTIFACT_BASE_URL ?? "",
      ),
      "import.meta.env.OPENSTEER_RUNNER_SOURCE_REVISION": JSON.stringify(
        process.env.OPENSTEER_RUNNER_SOURCE_REVISION ?? process.env.OPENSTEER_SOURCE_REVISION ?? "",
      ),
      // Only the distinction belongs in the scripts. The revision itself would invalidate
      // the shared chunk and all of its importers every time a release is cut.
      "import.meta.env.OPENSTEER_STANDARD_INTERFACE": JSON.stringify(
        !process.env.OPENSTEER_INTERFACE_BASE &&
          /^[0-9a-f]{40}$/u.test(process.env.OPENSTEER_SOURCE_REVISION ?? "")
          ? "1"
          : "",
      ),
    },
    plugins: [
      {
        // What the build was made from, which the Home records when it is published as the
        // person's interface.
        apply: "build",
        generateBundle() {
          this.emitFile({
            type: "asset",
            fileName: interfaceStampPath,
            source: `${JSON.stringify(interfaceStamp(repositoryRoot))}\n`,
          });
        },
        name: "opensteer-interface-stamp",
      },
      {
        // What notices that the app's scripts did not arrive cannot be one of them.
        apply: "build",
        name: "opensteer-start-watch",
        generateBundle() {
          this.emitFile({ type: "asset", fileName: startWatchPath, source: startWatch });
        },
        transformIndexHtml: (_html, { filename }) =>
          filename.endsWith("/index.html")
            ? [
                {
                  attrs: { async: true, src: `/${startWatchPath}` },
                  injectTo: "head-prepend",
                  tag: "script",
                },
              ]
            : [],
      },
      {
        // `main.tsx` decides which window this is and then imports the app: found out only once it
        // has run, that is one more trip to the Home. Named in the page, the app comes with it.
        apply: "build",
        name: "opensteer-app-preload",
        transformIndexHtml: {
          order: "post",
          handler: (html, { bundle, filename }) =>
            filename.endsWith("/index.html")
              ? appFiles(bundle ?? {})
                  .filter((file) => !html.includes(`/${file}"`))
                  .map((file) => ({
                    attrs: { crossorigin: true, href: `/${file}`, rel: "modulepreload" },
                    injectTo: "head" as const,
                    tag: "link",
                  }))
              : [],
        },
      },
      {
        apply: "build",
        name: "opensteer-start-picture",
        transformIndexHtml: {
          order: "post",
          handler: (html, { filename }) =>
            filename.endsWith("/index.html") ? withStartPicture(html) : html,
        },
      },
      {
        configurePreviewServer(server) {
          installLocalBoundary(server);
        },
        configureServer(server) {
          installLocalBoundary(server);
        },
        name: "opensteer-local-web-boundary",
      },
    ],
    preview: {
      host: localWebBindAddress,
      port,
      strictPort: true,
    },
    server: {
      // The Host authorizes app capabilities and supplies their opaque-origin CORS response.
      cors: { preflightContinue: true },
      host: localWebBindAddress,
      port,
      proxy: localHostProxyRoutes,
      strictPort: true,
    },
    test: {
      environment: "node",
      include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    },
  };
});
