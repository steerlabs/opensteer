import type { HostSessionObservation } from "@opensteer/client/auth";
import { ClientOperationError } from "@opensteer/client/connections";
import { parseCompanyFolder, type DeploymentId } from "@opensteer/core";
import { unsupportedHostFeature, type HostApiClient } from "@opensteer/protocol";
import { ofAdministrators, type SystemFolderContent } from "@opensteer/shared/systemFolder";
import { hostApiData } from "../connections/desktop-host-api.js";

/**
 * This computer stays off an Opensteer, for the one sentence the person reads. Its reason marks
 * the sentence as one to show as it is (`ClientFailure.said`):
 * - `company-attach`: that Opensteer is not of this computer's company, and says so each time;
 * - `company-folder`: nothing in the System folder counts, until somebody repairs it.
 */
export class CompanyAttachRefusal extends ClientOperationError {
  /** Asked again, the answer is the same. */
  readonly stands: boolean;
  constructor(sentence: string, reason: "company-attach" | "company-folder") {
    super(sentence, "blocked", {
      code: "forbidden",
      kind: "rejection",
      provenance: "host",
      reason,
      retryable: false,
    });
    this.stands = reason === "company-attach";
  }
}

interface HostSessions {
  abandonAuthorization(deploymentId: string): void;
  closeCurrent(): Promise<void>;
  establish(deploymentId: string, interactive?: boolean): Promise<HostSessionObservation>;
  subscribe(listener: (observation: HostSessionObservation) => void): () => void;
}

interface CompanyAttachOptions {
  readonly folder: () => Promise<SystemFolderContent>;
  /** This computer's own Opensteer, whether or not it runs. */
  readonly own: () => Promise<string | null>;
  readonly api: (deploymentId: DeploymentId) => HostApiClient;
}

/**
 * On a computer IT tied to one company, this app attaches it only to an Opensteer that joined
 * that company's server: as the window's own, and as another computer of it. Which company an
 * Opensteer belongs to is that Opensteer's to say. This computer's own is left out: its Host
 * reads the same folder and answers with its gate until it has joined.
 */
export class CompanyAttachRule {
  readonly #options: CompanyAttachOptions;
  /** The company's server, or why nobody knows which it is; null on a computer IT tied to none. */
  #lock: { readonly server: string } | { readonly problem: string } | null = null;

  constructor(options: CompanyAttachOptions) {
    this.#options = options;
  }

  /** Read before this app starts anything, and again whenever it is about to attach. */
  async read() {
    const found = await this.#options.folder();
    const folder = this.#lock ? found : ofAdministrators(found);
    if (folder.kind !== "files") return (this.#lock = folder.kind === "none" ? null : folder);
    const parsed = parseCompanyFolder(folder);
    if (!parsed.ok) return (this.#lock = parsed);
    return (this.#lock = "lock" in parsed ? { server: parsed.lock } : null);
  }

  /** Asks and changes nothing, also of an Opensteer this app has not opened. */
  async assertMayAttach(deploymentId: DeploymentId, signal?: AbortSignal): Promise<void> {
    const lock = await this.read();
    if (!lock || (await this.#options.own()) === deploymentId) return;
    if ("problem" in lock) throw new CompanyAttachRefusal(lock.problem, "company-folder");
    const api = this.#options.api(deploymentId);
    const answer = await api["company.get"]({}, signal ? { signal } : undefined);
    // An Opensteer from before companies has none.
    const old = !answer.ok && answer.error.reason === unsupportedHostFeature.reason;
    const company = old ? null : hostApiData(answer).company;
    if (
      company?.server !== lock.server ||
      company.status === "not-joined" ||
      company.status === "ended"
    )
      throw new CompanyAttachRefusal(
        `This computer belongs to the company at ${new URL(lock.server).host}, so it can only use an Opensteer that joined it.`,
        "company-attach",
      );
  }

  /** The window's sessions behind the rule: none counts as ready before the rule allows it. */
  guard(sessions: HostSessions): HostSessions {
    const allows = (id: string) => this.assertMayAttach(id as DeploymentId);
    return {
      ...sessions,
      establish: async (id, interactive) => {
        const observation = await sessions.establish(id, interactive);
        if (observation.outcome === "ready") await allows(id);
        return observation;
      },
      subscribe: (listener) =>
        sessions.subscribe((observation) => {
          if (!this.#lock || observation.outcome !== "ready") return listener(observation);
          // A refusal is said by the attempt itself (`establish`), never by this news of it.
          void allows(observation.deploymentId).then(
            () => listener(observation),
            () => undefined,
          );
        }),
    };
  }
}
