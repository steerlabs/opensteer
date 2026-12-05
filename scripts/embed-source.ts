import type { Plugin } from "esbuild";

/**
 * Carries source text inside a bundle. An app that needs files it does not
 * import as code (browser guest modules, the `opensteer` CLI) reads them from
 * its checkout when run from source and from `define` in every bundle, so no
 * distribution has to ship those files beside it. The consuming module reads
 * the constant as it loads: a bundle built without this plugin fails to start.
 */
export function embedSource(name: string, define: string, read: () => unknown): Plugin {
  return {
    name: `embed-${name}`,
    setup(build) {
      const source = JSON.stringify(read());
      build.initialOptions.define = { ...build.initialOptions.define, [define]: source };
      build.onEnd((result) => {
        if (result.errors.length === 0 && source !== JSON.stringify(read()))
          return { errors: [{ text: `The embedded ${name} source changed during the build.` }] };
        return undefined;
      });
    },
  };
}
