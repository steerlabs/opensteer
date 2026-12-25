import { readFileSync } from "node:fs";
import { CloudComputerSecretCipher } from "../cloud-computers/secret-cipher.js";
import { loadControlPlaneConfig } from "../config.js";
import { createControlPlaneDatabase } from "../database/database.js";
import { ControlPlaneError } from "../server/errors.js";
import { checkProblems, CompanyStore } from "./company-store.js";

const afterRemoval = `Their Accounts are ordinary ones from then on: Google and Apple open one for whoever has its
email. For a company that gave up a domain, that is whoever holds the domain next. See "Before
you remove a company" in docs/company-sign-in.md.`;

const usage = `Usage: node dist/companies/company-operator-main.js <command>

  list
  add <json-file> | change <id> <json-file> | remove <id>
  check [id]
  allow <id> <email>

add JSON: {"id":"acme","name":"Acme","domains":["acme.com"],"issuer":"https://acme.okta.com",
           "clientId":"...","clientSecret":"..."}
change JSON: any of name, domains (the whole new list), clientSecret. The issuer and
client ID never change: the company's people are known by them.
The files hold a secret: keep them mode 0600 and delete them afterwards.

The provider must be reachable from the internet: add and change refuse one that is not, and
check fails for one that no longer is.

add prints the TXT record each domain needs. check asks DNS for them: only a domain whose record
is there signs anybody in. check fails for one whose record is missing or gone.

remove signs the company's people out everywhere. If it breaks off, run it again.
${afterRemoval}

allow lets the provider open the Account with that email once within seven days, for a person IT
made anew or after a company changed its provider. Whoever signs in with the email gets that
Account and all that is in it. See docs/company-sign-in.md.`;

async function main([action, subject, file, ...rest]: readonly string[]): Promise<void> {
  if (!action || ["--help", "-h", "help"].includes(action)) {
    console.info(usage);
    return;
  }
  const config = loadControlPlaneConfig();
  const database = createControlPlaneDatabase({
    connectionString: config.databaseUrl,
    maxConnections: 1,
  });
  const companies = new CompanyStore(database, {
    publicOrigin: config.publicOrigin,
    secrets: new CloudComputerSecretCipher(config.adoptionOperationKey),
  });
  try {
    let result: unknown;
    if (action === "list" && !subject) result = await companies.list();
    else if (action === "check" && !file) {
      const checked = await companies.check(subject);
      result = checked;
      for (const problem of checkProblems(checked)) {
        console.error(problem);
        process.exitCode = 1;
      }
    } else if (action === "add" && subject && !file)
      result = await companies.add(readJson(subject));
    else if (action === "remove" && subject && !file) {
      result = await companies.remove(subject);
      console.error(afterRemoval);
    } else if (action === "change" && subject && file && rest.length === 0)
      result = await companies.change(subject, readJson(file));
    else if (action === "allow" && subject && file && rest.length === 0)
      result = await companies.allow(subject, file);
    else throw new ControlPlaneError("bad_request", usage);
    console.info(JSON.stringify(result, null, 2));
  } finally {
    await database.destroy();
  }
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    // Never the content: it holds a client secret.
    throw new ControlPlaneError("bad_request", `Could not read JSON from ${path}`);
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof ControlPlaneError ? error.message : "Company command failed");
  process.exitCode = 1;
});
