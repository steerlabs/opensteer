import { createRequire, syncBuiltinESMExports } from "node:module";

const dns = createRequire(import.meta.url)("node:dns/promises") as {
  lookup: (host: string, options: { readonly all: true }) => Promise<unknown>;
};

/**
 * What names lead to in a test, asked by the operator's command and by the sign-in plugin alike:
 * a public address, unless `names` says other addresses or the error the lookup fails with.
 */
export function answerLookups(names: ReadonlyMap<string, readonly string[] | string>): () => void {
  const real = dns.lookup;
  dns.lookup = async (host) => {
    const answer = names.get(host) ?? ["93.184.215.14"];
    if (typeof answer === "string") throw Object.assign(new Error(answer), { code: answer });
    return answer.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  };
  syncBuiltinESMExports();
  return () => {
    dns.lookup = real;
    syncBuiltinESMExports();
  };
}
