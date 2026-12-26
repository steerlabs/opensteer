import { HomeHealthReportSchema, reportTime } from "@opensteer/protocol/problems";

export interface CloudComputerVersion {
  readonly title: string;
  readonly detail: string | null;
}

// Read just these facts from the report preview. Unknown problems or fields in a newer
// release must not hide the running version. Diagnostics still shows the original bytes.
const release = HomeHealthReportSchema.pick({ schema: true, version: true, home: true })
  .strip()
  .extend({ lastUpdate: HomeHealthReportSchema.shape.lastUpdate.catch(undefined) });

export function cloudComputerVersion(
  body: string | null,
  now = new Date(),
): CloudComputerVersion | null {
  if (!body) return null;
  let report: unknown;
  try {
    report = JSON.parse(body);
  } catch {
    return null;
  }
  const current = release.safeParse(report).data;
  if (!current || current.home !== "cloud-computer" || current.version === "0.0.0") return null;
  const last = current.lastUpdate;
  const title = `Cloud Computer · ${current.version}`;
  const versionOnly = { title, detail: null };
  // A routine check can record "updated" without a fromVersion (deploy/home/update.sh,
  // settled). The running process can also be newer than the last maintenance sample.
  if (!last?.fromVersion || !last.toVersion) return versionOnly;
  const at = new Date(last.at);
  if (!Number.isFinite(at.getTime()) || at > now || reportTime(at) !== last.at) return versionOnly;
  if (last.result === "updated" && last.toVersion === current.version) {
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    const day =
      at.toDateString() === now.toDateString()
        ? "today"
        : at.toDateString() === yesterday.toDateString()
          ? "yesterday"
          : at.toLocaleDateString(undefined, {
              month: "short",
              day: "numeric",
              ...(at.getFullYear() !== now.getFullYear() && { year: "numeric" }),
            });
    return { title, detail: `Updated ${day}` };
  }
  if (last.fromVersion !== current.version) return versionOnly;
  // This can also mean the operator deliberately went back to the previous release.
  if (last.result === "not-retried")
    return { title, detail: "Still running the previous version." };
  if (last.result === "rolled-back" || last.result === "failed")
    return { title, detail: "The last update didn’t install." };
  return versionOnly;
}
