import { requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";

export type * from "./iphone-apps-types.js";
import type {
  IphoneAppsBridge,
  IphoneAppsErrorCode,
  IphoneAppsSnapshot,
} from "./iphone-apps-types.js";

interface NativeIphoneApps extends Omit<IphoneAppsBridge, "subscribe"> {
  addListener(
    event: "onChange",
    listener: (snapshot: IphoneAppsSnapshot) => void,
  ): {
    remove(): void;
  };
}

function unsupportedError(): Error & { code: IphoneAppsErrorCode } {
  return Object.assign(new Error("This iPhone cannot join Opensteer."), {
    code: "unsupported" as const,
  });
}

const unsupportedSnapshot: IphoneAppsSnapshot = {
  revision: 0,
  supported: false,
  unsupportedReason: Platform.OS === "ios" ? "ios-version" : "not-ios",
  deviceName: "iPhone",
  enrollment: null,
  connection: "none",
  retryAt: null,
  issue: null,
  issueMessage: null,
  permissions: {},
  working: 0,
};

const refuse = async (): Promise<never> => {
  throw unsupportedError();
};

const unsupported: IphoneAppsBridge = {
  getSnapshot: () => unsupportedSnapshot,
  subscribe: () => () => undefined,
  prepare: refuse,
  beginIssuance: refuse,
  clearRemoved: async () => undefined,
  enroll: refuse,
  discardPendingEnrollment: refuse,
  retarget: refuse,
  leave: () => ({ deploymentId: null, runnerId: null }),
  completeLeave: async () => undefined,
  signSessionBinding: refuse,
  requestPermission: refuse,
  chooseContacts: refuse,
  choosePhotos: refuse,
};

const native =
  Platform.OS === "ios" ? requireOptionalNativeModule<NativeIphoneApps>("IphoneApps") : null;

export const iphoneApps: IphoneAppsBridge =
  native === null
    ? unsupported
    : {
        getSnapshot: () => native.getSnapshot(),
        subscribe: (listener) => {
          const subscription = native.addListener("onChange", listener);
          return () => subscription.remove();
        },
        prepare: (input) => native.prepare(input),
        beginIssuance: (input) => native.beginIssuance(input),
        clearRemoved: () => native.clearRemoved(),
        enroll: (input) => native.enroll(input),
        discardPendingEnrollment: () => native.discardPendingEnrollment(),
        retarget: (pairing) => native.retarget(pairing),
        leave: () => native.leave(),
        completeLeave: (input) => native.completeLeave(input),
        signSessionBinding: (input) => native.signSessionBinding(input),
        ...(native.signPresence ? { signPresence: (input) => native.signPresence!(input) } : {}),
        requestPermission: (feature) => native.requestPermission(feature),
        chooseContacts: () => native.chooseContacts(),
        choosePhotos: () => native.choosePhotos(),
      };
