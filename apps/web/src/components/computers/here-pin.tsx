import { deviceWords } from "@opensteer/client/computers";

/** The one mark that tags the device the reader is currently using. */
export function HerePin() {
  return <span className="here-pin">{deviceWords("devices.tag.thisDevice")}</span>;
}
