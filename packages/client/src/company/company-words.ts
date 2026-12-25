/**
 * What every app says about a company, in one place. The Home decides and gives its reasons as
 * finished sentences (`problem`); these are only the words around them.
 */
export const companyWords = {
  entry: "Company",
  joinField: "Company server",
  opening: "Opening your browser…",
  browserTitle: "Continue in your browser",
  notFinished: "Joining didn’t finish. Try again.",
  notCancelled: "Joining couldn’t be stopped. Close the company’s page in your browser.",
  openAgain: "Open again",
  cancel: "Cancel",
  checkNow: "Check now",
  checking: "Checking…",
  joinAgain: "Join again",
  joined: "Opening Opensteer…",
  leaving: "Leaving…",
  askIt: "Questions? Ask your company’s IT.",
} as const;

/** A server's address in a sentence or on a button: its host alone. */
export const companyServerHost = (server: string): string => URL.parse(server)?.host ?? server;

export interface CompanyFact {
  readonly key: "gives" | "limits" | "private" | "told" | "ends";
  readonly text: string;
}

/**
 * What of the person's work the company may come to see. Its AI accounts and plugins are at
 * addresses of its own, so no screen says that it sees nothing.
 */
export function companyMaySee(name: string | null): string {
  return `Your chats are stored in your Opensteer. ${name ?? "The company"} may see what goes through its AI accounts and plugins, such as your messages and files.`;
}

/** What the Home reports to the company's server, whole (`CompanyCheckIn`). */
export function companyIsTold(name: string | null): string {
  return `${name ?? "The company"} is told your computer’s name, which versions you use and what isn’t working.`;
}

/**
 * What joining means, said before any browser opens. `locked`: IT tied this computer to the
 * company, so the person can't leave by themselves.
 */
export function companyJoinFacts(name: string | null, locked = false): readonly CompanyFact[] {
  const it = name ?? "The company";
  return [
    { key: "gives", text: `${it} can give your agents instructions, AI accounts and plugins.` },
    {
      key: "limits",
      text: `${it} can limit what agents may do, and turn off your own AI accounts, plugins, connected agents and other computers here.`,
    },
    { key: "private", text: companyMaySee(name) },
    { key: "told", text: companyIsTold(name) },
    {
      key: "ends",
      text: `${locked ? it : `You can leave at any time, and ${name ?? "the company"}`} can end access. Then what it gave goes away, and your chats stay.`,
    },
  ];
}

/** Where joining can be done, for a phone or a browser elsewhere. */
export function companyFinishOn(computer: string): string {
  return `Joining has to be done on ${computer}. Open Opensteer there, then Settings › Company.`;
}
