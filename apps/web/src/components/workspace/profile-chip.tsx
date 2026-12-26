import { useRef, useState } from "react";
import { deviceElsewhere } from "@opensteer/client/computers";
import { useNavigate } from "react-router";
import {
  browserIdentity,
  hostedPlaces,
  type HostClient,
  type HostedBrowser,
  type HostSnapshot,
  type PlaceItem,
} from "@opensteer/client/host";
import { useHostSelector } from "@opensteer/client/react";
import { DeviceLabel } from "../computers/device-label.js";
import { useHereId } from "../computers/here.js";
import { Icon } from "../icon.js";
import { Popover } from "../popover.js";
import { ProfileAvatar, browserPresentation, browserWords } from "./identity.js";
import { OpenInRow } from "./open-in.js";

/**
 * The omnibox's first word: who this page browses as. Its menu names the
 * computer and offers the page to another identity.
 */
export function ProfileChip({
  disabled,
  hostClient,
  hosted,
  place,
}: {
  readonly disabled: boolean;
  readonly hostClient: HostClient;
  readonly hosted?: HostedBrowser["placement"] | undefined;
  readonly place: PlaceItem | null;
}) {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const chipRef = useRef<HTMLButtonElement | null>(null);
  const hereId = useHereId();
  const machines = useHostSelector(hostClient, selectMachines);
  const profiles = useHostSelector(hostClient, selectProfiles);
  const placements = useHostSelector(hostClient, selectPlacements);
  // A launch may have no catalog row. Never borrow the previous tab's identity.
  const presentation = place
    ? browserPresentation(place)
    : hosted
      ? {
          identity: browserIdentity(hosted.profileId, profiles),
          computerId: hosted.computerId,
          computer:
            hostedPlaces(placements).find((row) => row.browserId === hosted.browserId)?.placement
              .label ?? "Cloud Computer",
        }
      : null;
  if (!presentation) return null;
  const device = deviceElsewhere(machines, presentation.computerId, hereId);
  const whole = browserWords(presentation, hereId);
  const guest = presentation.identity.kind === "guest";
  return (
    <>
      <button
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={`Using ${presentation.identity.name}. Profile options`}
        className={open ? "profile-chip is-open" : "profile-chip"}
        onClick={() => setOpen((value) => !value)}
        ref={chipRef}
        title={presentation.identity.name}
        type="button"
      >
        <ProfileAvatar identity={presentation.identity} size={16} />
        <span className="profile-chip__name" title={presentation.identity.name}>
          {presentation.identity.name}
        </span>
      </button>
      {open && chipRef.current ? (
        <Popover
          anchor={chipRef.current}
          below
          className="popover--surface popover--chip"
          label={`Using ${whole}`}
          onClose={() => setOpen(false)}
        >
          <div className="chip-menu__head">
            <ProfileAvatar identity={presentation.identity} size={26} />
            <span className="chip-menu__words">
              <span className="chip-menu__using" title={presentation.identity.name}>
                Using {presentation.identity.name}
              </span>
              {device ? (
                <DeviceLabel className="chip-menu__where" device={device} />
              ) : hosted && presentation.computerId !== hereId ? (
                <span className="chip-menu__where">{presentation.computer}</span>
              ) : null}
            </span>
          </div>
          {guest ? (
            <p className="chip-menu__note">
              Started without saved sign-ins. Sign-ins aren’t saved when this browser closes.
            </p>
          ) : null}
          <div className="picker__section">
            {place ? (
              <OpenInRow
                disabled={disabled}
                hostClient={hostClient}
                onDone={() => setOpen(false)}
                place={place}
                presentation={presentation}
              />
            ) : null}
            <button
              className="picker__row"
              onClick={() => {
                setOpen(false);
                void navigate("/settings/sign-ins/browsers");
              }}
              role="menuitem"
              type="button"
            >
              <span className="picker__check picker__check--icon">
                <Icon name="settings" />
              </span>
              <span className="picker__label">Manage profiles…</span>
            </button>
          </div>
        </Popover>
      ) : null}
    </>
  );
}

const selectProfiles = (snapshot: HostSnapshot) => snapshot.browserProfiles;
const selectPlacements = (snapshot: HostSnapshot) => snapshot.browserPlacements;
const selectMachines = (snapshot: HostSnapshot) => snapshot.machines;
