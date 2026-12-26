import { mkdir, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const postgresImage =
  "postgres:18-alpine@sha256:160c9d77c84f677c94b26bd4756374f9e5a482a2d225b727776e4d8ad864bf58";

/**
 * pg_dump, pg_restore and psql of the test server's own major version. A test run names them with
 * OPENSTEER_TEST_POSTGRES_BIN_DIR; otherwise they run from the server's image, which sees the
 * temporary folder where every test keeps its files.
 */
export async function postgresTools(directory: string): Promise<string> {
  const configured = process.env.OPENSTEER_TEST_POSTGRES_BIN_DIR;
  if (configured) return configured;
  const bin = join(directory, "postgres-bin");
  await mkdir(bin);
  // On Linux the container shares the host's network; elsewhere it reaches the host by name.
  const [network, rewrite] =
    process.platform === "linux"
      ? ["--network host", ""]
      : [
          "",
          'for a; do shift; case "$a" in --host=127.0.0.1|--host=localhost) a=--host=host.docker.internal;; postgres*://*@127.0.0.1:*|postgres*://*@localhost:*) a="${a%%@*}@host.docker.internal:${a##*@*:}";; esac; set -- "$@" "$a"; done\n',
        ];
  const files = await realpath(tmpdir());
  for (const tool of ["pg_dump", "pg_restore", "psql"]) {
    const path = join(bin, tool);
    await writeFile(
      path,
      `#!/bin/sh\n${rewrite}exec docker run --rm -i -e PGPASSWORD -e PGCONNECT_TIMEOUT -e PGOPTIONS -v ${files}:${files} ${network} ${postgresImage} ${tool} "$@"\n`,
      { mode: 0o700, flag: "wx" },
    );
  }
  return bin;
}
