import {
  computerGlyph,
  computerVersionLine,
  deviceWords,
  mainComputerWords,
  type DeviceRowTone,
  type DeviceScreenRow,
  type HomeSymbol,
  type MainComputerView,
} from "@opensteer/client/computers";
import { computerIcon } from "../computers/device-art.js";
import { HerePin } from "../computers/here-pin.js";
import { Icon, type IconName } from "../icon.js";

/** The glyph for the computer the agents run on. */
export const homeIcons: Readonly<Record<HomeSymbol, IconName>> = {
  laptop: "laptop",
  server: "server",
  cloud: "cloud",
};

/** The status dot beside a device's status, by tone. */
export const toneDots: Readonly<Record<DeviceRowTone, string>> = {
  online: "ok",
  asleep: "warn",
  attention: "warn",
  waiting: "busy",
  offline: "muted",
};

type DeviceRowProps =
  | { readonly row: DeviceScreenRow; readonly main?: never }
  | { readonly row: DeviceScreenRow | undefined; readonly main: MainComputerView };

/** The main computer can be known before its device is listed. When both are
 * present, combine the host's status and the device's capabilities in one row. */
export function DeviceRowContents({
  row,
  main,
  summary,
}: DeviceRowProps & { readonly summary?: string | undefined }) {
  const icon =
    main && main.symbol !== "laptop"
      ? homeIcons[main.symbol]
      : row
        ? computerIcon(computerGlyph(row.machine))
        : homeIcons.laptop;
  const tone = main ? main.tone : row.tone;
  const name = main ? main.name : row.title;
  // The computer the agents run on says so above its name; anywhere else its row carries a tag.
  const tag = !main && row.main ? deviceWords("devices.tag.main") : null;
  const detail =
    row &&
    [computerVersionLine(row.machine), summary ? null : row.online?.uses]
      .filter(Boolean)
      .join(" · ");
  const status = (
    <span className="card__row-detail devices-row__status">
      <span aria-hidden className={`status-dot status-dot--${toneDots[tone]}`} />
      {main ? main.summary : (row.online?.label ?? row.detail)}
    </span>
  );
  const inline = !!summary || tone === "attention" || tone === "waiting";
  return (
    <>
      <span aria-hidden className="devices-row__glyph">
        <Icon name={icon} />
      </span>
      <span className="card__row-body">
        {main ? (
          <span className="card__row-detail devices-row__lead" id="devices-main-lead">
            {mainComputerWords("label")}
          </span>
        ) : null}
        <span
          className="card__row-title devices-row__title"
          id={main ? "devices-main-title" : undefined}
        >
          <span className="devices-row__name">{name}</span>
          {tag && name !== tag ? <span className="devices-row__tag">{tag}</span> : null}
          {row?.thisDevice && main?.kind !== "this-mac" ? <HerePin /> : null}
          {row?.temporary ? (
            <span className="chip devices-row__badge">
              {deviceWords("devices.temporary.badge")}
            </span>
          ) : null}
        </span>
        {detail ? <span className="card__row-detail">{detail}</span> : null}
        {inline ? status : null}
      </span>
      {summary ? <span className="rule-summary">{summary}</span> : null}
      {inline ? null : status}
      {!main || main.machineId ? (
        <Icon className="devices-row__chevron" name="chevron-right" />
      ) : null}
    </>
  );
}
