import { isRecord } from "@opensteer/shared/isRecord";
import type { AcpInspectionSnapshot } from "./types.js";

/** ACP v1 uses a boolean. ACP v2 signals support with a capability object. */
export function acpAcceptsImages(info: AcpInspectionSnapshot) {
  const caps = info.agentCapabilities;
  if (info.protocolVersion === 1)
    return isRecord(caps.promptCapabilities) && caps.promptCapabilities.image === true;
  return (
    info.protocolVersion === 2 &&
    isRecord(caps.session) &&
    isRecord(caps.session.prompt) &&
    isRecord(caps.session.prompt.image)
  );
}

export function fxSteering(info: AcpInspectionSnapshot) {
  const meta = info.agentCapabilities._meta;
  return (
    info.protocolVersion === 1 && isRecord(meta) && isRecord(meta.fx) && meta.fx.steering === true
  );
}
