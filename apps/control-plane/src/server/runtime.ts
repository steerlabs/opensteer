import { sweepComputerAccess } from "../cloud-computers/access.js";
import { cloudDepartureClosed } from "../cloud-computers/arrivals.js";
import { billingErrorDetails, billingEvent } from "../cloud-computers/billing-error.js";
import { appsDomainTrialWarningMessage } from "@opensteer/control-plane-protocol/app-host-domain";
import { followHomeReleases } from "../cloud-computers/home-release-follower.js";
import { noteConfiguredRelease, ownBrowserStanding } from "../cloud-computers/home-releases.js";
import { logAccountEvent } from "./events.js";
import { sendHeartbeat } from "@opensteer/shared/heartbeat";
import { AgentDirectoryStore } from "../agent-directory/store.js";
import { CloudComputerClaims } from "../cloud-computers/claim.js";
import { cloudComputerPortalPath } from "../cloud-computers/portal-pages.js";
import { CloudComputerStore } from "../cloud-computers/store.js";
import type {
  WorkspaceExtensionV1,
  WorkspaceProvider,
} from "../cloud-computers/workspace-provider.js";
import { CloudComputerIdSchema } from "@opensteer/control-plane-protocol";
import { CompanyStore } from "../companies/company-store.js";
import { CloudComputerStripe } from "../cloud-computers/stripe.js";
import { appleClientSecret } from "../auth/apple-sign-in.js";
import {
  ControlPlaneAuthenticator,
  createAccountProfiles,
  createControlPlaneAuth,
} from "../auth/auth.js";
import { BetterAuthAccountAdoptionCompletionGrantIssuer } from "../adoption/adoption-grant-issuer.js";
import { AdoptionOperationCipher } from "../adoption/adoption-operation-crypto.js";
import { HttpHostAccountAdoptionProofVerifier } from "../adoption/adoption-verifier.js";
import {
  CloudflareConnectProvider,
  type ConnectResourceProvider,
} from "../account/cloudflare-connect-provider.js";
import { assertNativeOAuthConfig, type ControlPlaneConfig } from "../config.js";
import { ConnectLifecycleService } from "../account/connect-lifecycle.js";
import { createControlPlaneDatabase } from "../database/database.js";
import { HostedOAuthBrokerService } from "../auth/hosted-oauth-broker-service.js";
import { HostedOAuthBrokerStore } from "../auth/hosted-oauth-broker-store.js";
import { migrateControlPlaneToLatest } from "../database/migrations.js";
import { PersonalAccountLinkOperationCipher } from "../account/personal-account-link-operation-crypto.js";
import { PersonalRemoteAccountService } from "../account/personal-remote-account.js";
import { portalCallbackUri, portalOAuthClientId, portalOAuthScopes } from "../portal/portal.js";
import { PortalSessionStore } from "../portal/portal-sessions.js";
import { createControlPlaneServer } from "./server.js";
import { WorkspaceExtensionError } from "./workspace-extension.js";
import { ApnsClient } from "../notifications/apns-client.js";
import { FcmClient } from "../notifications/fcm-client.js";
import {
  NotificationDeliveryWorker,
  type PushSender,
} from "../notifications/notification-delivery-worker.js";
import { ControlPlaneNotificationStore } from "../notifications/notification-store.js";
import { NotificationTokenCipher } from "../notifications/notification-token-cipher.js";
import { ControlPlaneStore } from "../database/store.js";
import { ensureBrowserApps } from "../cloud-computers/browser-app.js";
import { CloudComputerSecretCipher } from "../cloud-computers/secret-cipher.js";
import { googleServiceAccountVerifier } from "../cloud-computers/provisioner-verifier.js";
import { PostHogTelemetryForwarder } from "../telemetry/posthog-forwarder.js";
import { ControlPlaneTelemetryStore } from "../telemetry/telemetry-store.js";
import { HostedAppsPublishingBridge } from "../hosted-apps/publish-token.js";
import { MainComputerLeaseStore } from "../main-computer/lease.js";
import { DeploymentTransferService, leaseTransfer } from "../main-computer/transfers.js";
import { cloudComputerTransfers } from "../main-computer/cloud-computer-transfers.js";
import { abandonDeployment } from "../main-computer/abandon.js";
import { ownerTransferView } from "../main-computer/owner-transfer.js";

const operationResultCleanupIntervalMilliseconds = 5 * 60 * 1_000;

/**
 * Callers can supply a tunnel provider or a publishing bridge. Account's
 * entrypoint only supplies a workspace factory when explicitly configured.
 */
export interface ControlPlaneDependencies {
  readonly workspaces?: (
    database: ReturnType<typeof createControlPlaneDatabase>,
    arrivingAgentHome?: Parameters<WorkspaceExtensionV1["open"]>[0]["arrivingAgentHome"],
  ) => WorkspaceProvider | Promise<WorkspaceProvider>;
  readonly connectProvider?: ConnectResourceProvider;
  readonly hostedAppsBridge?: HostedAppsPublishingBridge;
}

export function hasBrowserController(workspaces?: WorkspaceProvider) {
  return (
    typeof workspaces?.browserController === "function" ||
    typeof workspaces?.secondBrowserController === "function" ||
    typeof workspaces?.publicBrowserController === "function"
  );
}

export async function startControlPlane(
  config: ControlPlaneConfig,
  dependencies: ControlPlaneDependencies = {},
): Promise<{
  readonly close: () => Promise<void>;
}> {
  assertNativeOAuthConfig(config);
  const database = createControlPlaneDatabase({ connectionString: config.databaseUrl });
  // Does nothing until the billing pass is set up below; its minute timer covers that.
  let runBilling = (): void => undefined;
  // The store reports billing attention before the server and its logger exist.
  let logger: Parameters<typeof logAccountEvent>[0] | undefined;
  let secondDatabase: typeof database | undefined;
  let publicDatabase: typeof database | undefined;
  try {
    await migrateControlPlaneToLatest(database);
    const cloud = config.cloudComputers;
    let transfers: DeploymentTransferService | undefined;
    const workspaces =
      cloud && dependencies.workspaces
        ? await dependencies.workspaces(
            database,
            async (id) => (await transfers?.copyOffer(id, ["agent-home"])) ?? null,
          )
        : undefined;
    if (
      cloud?.preview &&
      cloud.personalLinux &&
      typeof workspaces?.setAccountStopped !== "function"
    ) {
      throw new WorkspaceExtensionError(
        "Personal Linux in preview requires setAccountStopped in the Account workspace extension. Install a version that provides it.",
      );
    }
    // All that its browser service's calls and passes get. The others' connections stay theirs.
    if (workspaces?.secondBrowserController)
      secondDatabase = createControlPlaneDatabase({
        connectionString: config.databaseUrl,
        maxConnections: 1,
      });
    if (typeof workspaces?.publicBrowserController === "function")
      publicDatabase = createControlPlaneDatabase({
        connectionString: config.databaseUrl,
        maxConnections: 1,
      });
    const appleSignIn = config.appleSignIn;
    const secrets = new CloudComputerSecretCipher(config.adoptionOperationKey);
    const auth = createControlPlaneAuth(database, {
      ...config,
      companySignIn: {
        secrets,
        onAllowanceUsed: (used) =>
          logAccountEvent(
            logger ?? console,
            "account.company.allowance_used",
            used,
            "A company's provider opened the Account the operator allowed",
          ),
      },
      ...(appleSignIn
        ? {
            apple: {
              clientId: appleSignIn.clientId,
              clientSecret: await appleClientSecret(appleSignIn),
            },
          }
        : {}),
    });
    const connectLifecycle = new ConnectLifecycleService(
      database,
      dependencies.connectProvider ??
        new CloudflareConnectProvider({
          ...config.connectCloudflare,
          managedDomain: config.connectDomain,
          ...(config.legacyManagedConnectDomains
            ? { legacyDomains: config.legacyManagedConnectDomains }
            : {}),
        }),
      {
        // The reason alone: it names no Opensteer, tunnel or address.
        onTunnelNotKept: (error) =>
          (logger ?? console).warn(
            { reason: error instanceof Error ? error.message : "unknown" },
            "A tunnel could not be kept at a switch and is made anew",
          ),
        managedConnectDomain: config.connectDomain,
        ...(config.legacyManagedConnectDomains
          ? {
              legacyManagedConnectDomains: config.legacyManagedConnectDomains.map(
                ({ domain }) => domain,
              ),
            }
          : {}),
      },
    );
    const cloudCipher = cloud ? secrets : undefined;
    const stripe = cloud
      ? new CloudComputerStripe({
          key: cloud.stripeKey,
          returnUrl: config.publicOrigin,
          tax: cloud.billing.tax,
        })
      : undefined;
    const cloudComputers =
      cloud && stripe && cloudCipher
        ? new CloudComputerStore(database, {
            ...(workspaces ? { workspaces } : {}),
            secondDatabase,
            publicDatabase,
            config: cloud,
            accountOrigin: config.publicOrigin,
            portalOrigin: config.portalOrigin,
            cipher: cloudCipher,
            stripe,
            returnUrl: new URL(cloudComputerPortalPath, config.portalOrigin),
            onBillingAttention: (message) =>
              logAccountEvent(logger ?? console, "account.billing.failed", {}, message),
          })
        : undefined;
    const store = new ControlPlaneStore(database, config.publicOrigin, {
      adoptionCompletionGrantIssuer: new BetterAuthAccountAdoptionCompletionGrantIssuer(
        auth,
        config.publicOrigin,
      ),
      adoptionOperationCipher: new AdoptionOperationCipher(config.adoptionOperationKey),
      adoptionProofVerifier: new HttpHostAccountAdoptionProofVerifier(),
      portalOrigin: config.portalOrigin,
    });
    const personalRemoteAccount = new PersonalRemoteAccountService({
      auth,
      database,
      issuer: config.publicOrigin,
      operationCipher: new PersonalAccountLinkOperationCipher(
        config.personalAccountLinkOperationKey,
      ),
      ...(cloudComputers ? { mayOpen: cloudComputers.requireAgreed.bind(cloudComputers) } : {}),
      departureClosed: (tx, id) => cloudDepartureClosed(tx, cloud?.departuresFrom, id),
    });
    const portalSessions = new PortalSessionStore(database);
    const hostedOAuthBrokerStore = config.hostedOAuth
      ? new HostedOAuthBrokerStore(database)
      : undefined;
    const hostedOAuthBroker =
      config.hostedOAuth && hostedOAuthBrokerStore
        ? new HostedOAuthBrokerService({
            applications: config.hostedOAuth.applications,
            encryptionPrivateKey: config.hostedOAuth.encryptionPrivateKey,
            issuer: config.publicOrigin,
            attemptContextEncryptionKey: config.hostedOAuth.attemptContextEncryptionKey,
            store: hostedOAuthBrokerStore,
          })
        : undefined;

    const push = config.push;
    // Withdrawing a registration needs only the database, so the store exists
    // even with no provider: sign-out must never depend on Apple or Google.
    const notifications = new ControlPlaneNotificationStore(database, {
      cipher: new NotificationTokenCipher(config.authSecret),
    });
    const telemetryStore = new ControlPlaneTelemetryStore(database);
    const telemetryForwarder = config.telemetryPosthog
      ? new PostHogTelemetryForwarder(config.telemetryPosthog)
      : undefined;
    const hostedAppsBridge =
      dependencies.hostedAppsBridge ??
      (config.hostedApps
        ? new HostedAppsPublishingBridge({
            publishApiUrl: config.hostedApps.publishApiUrl,
            hostedAppsDomain: config.hostedApps.domain,
            issuer: config.publicOrigin.origin,
            tokenSigningKeyPem: config.hostedApps.tokenSigningKeyPem,
            maxAppsPerAccount: config.hostedApps.maxAppsPerAccount,
            betaOnly: config.hostedApps.betaOnly,
          })
        : undefined);
    const apns = push?.apns ? new ApnsClient(push.apns) : undefined;
    const fcm = push?.fcm ? new FcmClient(push.fcm) : undefined;

    await store.ensureOfficialNativeClients({ clients: config.nativeOAuthClients });
    await store.ensureOfficialPortalClient({
      clientId: portalOAuthClientId,
      redirectUri: portalCallbackUri(config.portalOrigin),
      scopes: portalOAuthScopes,
    });
    const paused = await ensureBrowserApps(database, config.publicOrigin, config.browserApps ?? []);
    if (paused)
      logAccountEvent(
        console,
        "account.browser_apps.paused",
        {},
        `${paused} native browser app(s) with sign-ins are not in OPENSTEER_ACCOUNT_BROWSER_APPS: paused here, nobody signed out`,
      );
    // A Cloud Computer left waiting by an abandoned Opensteer installs a new one instead.
    const freshBoot = cloudComputers
      ? async (computerId: string) => {
          await cloudComputers
            .mutate(CloudComputerIdSchema.parse(computerId), "reissue")
            .catch((error: unknown) =>
              (logger ?? console).error(
                { err: error, computerId },
                "Rebuilding a Cloud Computer left waiting by an abandoned Opensteer failed",
              ),
            );
        }
      : undefined;
    const deploymentTransfers = new DeploymentTransferService(database, {
      operationKey: config.adoptionOperationKey,
      issuer: config.publicOrigin,
      ...(cloudComputers && cloudCipher
        ? {
            cloudComputers: cloudComputerTransfers(
              () => runBilling(),
              cloudCipher,
              (id) => cloudComputers.prepareCopies(id),
              cloud?.arrivalsFrom,
              cloud?.departuresFrom,
            ),
          }
        : {}),
      settleConnectHandoff: (deploymentId) => connectLifecycle.settleHandoff(deploymentId),
      ...(freshBoot ? { freshBoot } : {}),
    });
    transfers = deploymentTransfers;
    const server = await createControlPlaneServer(
      {
        accountCookieStage: config.accountCookieStage ?? "prepare",
        ...(appleSignIn ? { appleSignIn } : {}),
        ...(config.appReview ? { appReviewSignIn: true } : {}),
        auth,
        authenticator: new ControlPlaneAuthenticator(auth, database, config.publicOrigin),
        connectLifecycle,
        companies: new CompanyStore(database, { publicOrigin: config.publicOrigin, secrets }),
        ...(hostedOAuthBroker ? { hostedOAuthBroker } : {}),
        agentDirectory: new AgentDirectoryStore(database),
        mainComputer: {
          lease: new MainComputerLeaseStore(database, {
            openTransfer: leaseTransfer,
            aiPlansOff: cloud?.aiPlansOff,
            arrivalsFrom: cloud?.arrivalsFrom,
            previewFrom: cloud?.preview ? new Date(cloud.preview.from) : undefined,
            includedAi: cloud?.includedAi,
          }),
          ownerTransfer: (accountId, transferId) =>
            ownerTransferView(database, accountId, transferId),
          abandon: (accountId, deploymentId) =>
            abandonDeployment(database, accountId, deploymentId, {
              connectLifecycle,
              ...(freshBoot ? { freshBoot } : {}),
              departureClosed: (tx, id) => cloudDepartureClosed(tx, cloud?.departuresFrom, id),
            }),
          transfers: deploymentTransfers,
        },
        ...(cloud && cloudComputers
          ? {
              cloudComputers: {
                store: cloudComputers,
                claims: new CloudComputerClaims({
                  store: cloudComputers,
                  issuer: config.publicOrigin,
                  sign: async (claims) =>
                    (await auth.api.signJWT({ body: { payload: claims } })).token,
                }),
                kickBilling: () => runBilling(),
                ...(config.browserApps && hasBrowserController(workspaces)
                  ? { browserApps: { apps: config.browserApps, database } }
                  : {}),
                stripeWebhookSecret: cloud.stripeWebhookSecret,
                ...(config.websiteOrigin ? { websiteOrigin: config.websiteOrigin } : {}),
                verifyProvisioner: googleServiceAccountVerifier({
                  audience: config.publicOrigin.origin,
                  email: cloud.provisionerEmail,
                }),
              },
            }
          : {}),
        ...(config.iosAppUrl ? { iosAppUrl: config.iosAppUrl } : {}),
        ...(config.androidAppUrl ? { androidAppUrl: config.androidAppUrl } : {}),
        ...(config.desktopDownloadUrl ? { desktopDownloadUrl: config.desktopDownloadUrl } : {}),
        portalOrigin: config.portalOrigin,
        notifications,
        notificationPlatforms: [
          ...(apns ? ["ios" as const] : []),
          ...(fcm ? ["android" as const] : []),
        ],
        publicOrigin: config.publicOrigin,
        personalRemoteAccount,
        portalSessions,
        store,
        accountProfiles: createAccountProfiles(auth, database, config.publicOrigin),
        telemetry: {
          store: telemetryStore,
          ...(telemetryForwarder ? { forwarder: telemetryForwarder } : {}),
        },
        ...(hostedAppsBridge ? { hostedAppsBridge } : {}),
      },
      { logger: config.environment !== "test" },
    );
    await store.purgeExpiredRenewals();
    await store.purgeExpiredAdoptionResults();
    await personalRemoteAccount.purgeExpired();
    await portalSessions.purgeExpired();
    await hostedOAuthBrokerStore?.purgeExpired(new Date());
    logger = server.log;
    const billingError = (error: unknown) =>
      logAccountEvent(
        server.log,
        billingEvent(error),
        billingErrorDetails(error),
        "Cloud Computer billing reconciliation failed",
      );
    await cloudComputers?.requirePayments();
    await cloudComputers?.requireWorkspaces();
    await cloudComputers?.checkOffer().catch(billingError);
    // Record both pins before the first poll, even with the public follower off.
    if (cloud?.firstRelease) {
      const since = new Date();
      await noteConfiguredRelease(database, cloud.release, since);
      await noteConfiguredRelease(database, cloud.firstRelease.release, since);
    }
    await server.listen({ host: config.listenHost, port: config.listenPort });

    server.log.info({ apns: Boolean(apns), fcm: Boolean(fcm) }, "Push providers configured");
    if (cloud?.appsDomain && cloud.appsDomainTrial) {
      server.log.warn(
        { event: "account.cloud_computer.apps_domain_trial", appsDomain: cloud.appsDomain },
        appsDomainTrialWarningMessage(cloud.appsDomain),
      );
    }

    const notificationDelivery =
      apns || fcm
        ? new NotificationDeliveryWorker({
            onSettledFailure: (failure) =>
              server.log.warn(failure, "Notification delivery settled failed"),
            onError: (error) => server.log.error({ err: error }, "Notification delivery failed"),
            senders: {
              ...(fcm
                ? { android: (message: Parameters<typeof fcm.send>[0]) => fcm.send(message) }
                : {}),
              ...(apns
                ? {
                    ios: (message: Parameters<PushSender>[0]) => {
                      if (message.apsEnvironment === null)
                        throw new Error("iOS delivery has no APNs environment");
                      return apns.send({ ...message, apsEnvironment: message.apsEnvironment });
                    },
                  }
                : {}),
            },
            store: notifications,
          })
        : undefined;
    notificationDelivery?.start();

    let billingPass: Promise<boolean | void> | undefined;
    runBilling = () => {
      if (!billingPass && cloudComputers && cloud) {
        // A heartbeat only after a pass that ran here, start to end, with nothing failing.
        const refused = cloudComputers.browserOnly.takeRefusals();
        if (refused)
          logAccountEvent(server.log, "account.browser_signup.refused", { count: refused });
        let failed = false;
        const passError = (error: unknown) => {
          failed = true;
          billingError(error);
        };
        billingPass = cloudComputers
          .reconcileBilling(passError, {
            notReadyAfterMs: cloud.notReadyAfterMinutes * 60_000,
            onFinding: ({ event, ...fields }) => logAccountEvent(server.log, event, fields),
          })
          .then((ran) => {
            if (ran && !failed)
              sendHeartbeat(cloud.heartbeatUrl, {
                onError: (status) =>
                  logAccountEvent(server.log, "account.heartbeat.failed", { status }),
              });
            return ran;
          })
          .catch(billingError)
          .finally(() => {
            billingPass = undefined;
          });
      }
    };
    const billingTimer = cloudComputers ? setInterval(runBilling, 60_000) : undefined;
    billingTimer?.unref();
    runBilling();

    let browserPass: Promise<void> | undefined;
    const browserTimer =
      cloudComputers && hasBrowserController(cloudComputers.workspaces)
        ? setInterval(() => {
            const report = () => server.log.error("Browser erasure or sign-out pending");
            browserPass ??= cloudComputers.browsers
              .poll(report)
              .catch(report)
              .finally(() => {
                browserPass = undefined;
              });
          }, 1000)
        : undefined;
    browserTimer?.unref();
    let backupPass: Promise<void> | undefined;
    const backupError = () =>
      logAccountEvent(
        server.log,
        "account.backup.erasure_pending",
        {},
        "Cloud Computer backup erasure is pending",
      );
    const runBackupErasure = () => {
      if (!backupPass && cloudComputers) {
        backupPass = cloudComputers
          .reconcileBackupErasure(backupError)
          .catch(backupError)
          .finally(() => {
            backupPass = undefined;
          });
      }
    };
    const backupTimer = cloudComputers ? setInterval(runBackupErasure, 15_000) : undefined;
    backupTimer?.unref();
    runBackupErasure();

    // The Home's updates come from the public list; see home-release-follower.ts.
    let releasePass: Promise<void> | undefined;
    const started = new Date();
    const runReleasePass = () => {
      if (!cloud?.restoreRead || releasePass) return;
      const { release: configured, restoreRead } = cloud;
      releasePass = noteConfiguredRelease(database, configured, started)
        .then(() => followHomeReleases({ database, configured, restoreRead }))
        .then((news) => {
          if (!news) return;
          const { state, version, why } = news;
          logAccountEvent(
            server.log,
            state === "named" ? "account.home_release.named" : "account.home_release.refused",
            { version, ...(why ? { message: why } : {}) },
            why ?? `Every Cloud Computer is given ${version} now`,
          );
        })
        .catch((error) => server.log.error({ err: error }, "The public releases could not be read"))
        .finally(() => {
          releasePass = undefined;
        });
    };
    /** Said once, and again when it changes. */
    let ownBrowserSaid: string | undefined;
    const runOwnBrowserPass = () => {
      if (!cloud) return;
      ownBrowserStanding(database, cloud)
        .then((message) => {
          if (message && message !== ownBrowserSaid)
            logAccountEvent(server.log, "account.home_release.refused", { message }, message);
          ownBrowserSaid = message;
        })
        .catch((error) => server.log.error({ err: error }, "Own browsers could not be checked"));
    };
    const releaseTimer = cloud
      ? setInterval(() => {
          runReleasePass();
          runOwnBrowserPass();
        }, 30_000)
      : undefined;
    releaseTimer?.unref();
    runReleasePass();
    runOwnBrowserPass();

    // Keep provider work outside the transaction that stopped the computer.
    let accessPass: Promise<void> | undefined;
    const runAccessSweep = () => {
      if (accessPass) return;
      const failed = (err: unknown) => server.log.error({ err }, "Computer access change pending");
      accessPass = sweepComputerAccess(database, failed)
        .then(() =>
          Promise.all([
            connectLifecycle.sweepHandoffs((_id, err) => failed(err)),
            connectLifecycle.revokeOrphanedResources((_id, err) => failed(err)),
          ]),
        )
        .then(() => undefined)
        .catch(failed)
        .finally(() => {
          accessPass = undefined;
        });
    };
    const accessTimer = setInterval(runAccessSweep, 10_000);
    accessTimer.unref();
    runAccessSweep();

    let transferPass: Promise<void> | undefined;
    const runTransferSweep = () => {
      if (transferPass) return;
      transferPass = deploymentTransfers
        .sweep()
        .then(() => undefined)
        .catch((error) => server.log.error({ err: error }, "Transfer sweep failed"))
        .finally(() => {
          transferPass = undefined;
        });
    };
    const transferTimer = setInterval(runTransferSweep, 60_000);
    transferTimer.unref();
    runTransferSweep();

    let legacySweepPass: Promise<void> | undefined;
    const runLegacySweep = () => {
      if (legacySweepPass) return;
      legacySweepPass = connectLifecycle
        .sweepExpiredLegacyHostnames(new Date(), (deploymentId, error) =>
          server.log.error(
            { err: error, deploymentId },
            "Legacy Connect hostname sweep failed for deployment",
          ),
        )
        .then(() => undefined)
        .catch((error) => server.log.error({ err: error }, "Legacy Connect hostname sweep failed"))
        .finally(() => {
          legacySweepPass = undefined;
        });
    };
    runLegacySweep();

    const cleanup = setInterval(() => {
      runLegacySweep();
      void Promise.all([
        store.purgeExpiredRenewals(),
        store.purgeExpiredAdoptionResults(),
        personalRemoteAccount.purgeExpired(),
        portalSessions.purgeExpired(),
        telemetryStore.purgeExpired(new Date()),
        ...(hostedOAuthBrokerStore ? [hostedOAuthBrokerStore.purgeExpired(new Date())] : []),
      ]).catch((error) => server.log.error({ err: error }, "Operation result cleanup failed"));
    }, operationResultCleanupIntervalMilliseconds);
    cleanup.unref();

    let closePromise: Promise<void> | undefined;
    return {
      close: () => {
        closePromise ??= (async () => {
          clearInterval(cleanup);
          clearInterval(billingTimer);
          clearInterval(browserTimer);
          await browserPass;
          await cloudComputers?.browsers.shutdown();
          clearInterval(backupTimer);
          clearInterval(transferTimer);
          clearInterval(accessTimer);
          clearInterval(releaseTimer);
          await billingPass;
          await backupPass;
          await transferPass;
          await accessPass;
          await legacySweepPass;
          await notificationDelivery?.close();
          apns?.close();
          await server.close();
          // Last, since it may wait for an answer from the Internet. It ends with a write.
          await releasePass;
          await secondDatabase?.destroy();
          await publicDatabase?.destroy();
          await database.destroy();
        })();
        return closePromise;
      },
    };
  } catch (error) {
    await secondDatabase?.destroy();
    await publicDatabase?.destroy();
    await database.destroy();
    throw error;
  }
}
