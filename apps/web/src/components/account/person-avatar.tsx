import { useState } from "react";
import type { ShellPerson } from "../../account/shell-person.js";

/**
 * The signed-in person's picture, or their initials on the Account's avatar when there is no
 * picture or it doesn't load. Decorative: the name beside it is what a screen reader hears.
 */
export function PersonAvatar({
  person,
  size = "small",
}: {
  readonly person: ShellPerson;
  readonly size?: "small" | "medium" | "large";
}) {
  const [failed, setFailed] = useState<string | null>(null);
  const image = person.image && failed !== person.image ? person.image : null;
  const className = `account-avatar account-avatar--${size}`;
  if (image)
    return (
      <span aria-hidden className={`${className} account-avatar--image`}>
        <img
          alt=""
          decoding="async"
          onError={() => setFailed(image)}
          referrerPolicy="no-referrer"
          src={image}
        />
      </span>
    );
  return (
    <span aria-hidden className={className}>
      {person.initials}
    </span>
  );
}
