#!/usr/bin/env bash
# shellcheck disable=SC2154

# release_recipe MANIFEST OUT: the recipe a self-hosted Home's release manifest names, if any.
release_recipe() {
  jq -ce '.recipe | select(type == "object" and (.url | type) == "string" and
    (.sha256 | type) == "string" and (.sha256 | test("^[0-9a-f]{64}$")))' "$1" > "$2" 2>/dev/null ||
    rm -f -- "$2"
}

# release_waiting OLD NEW SEEN: a release whose images (NEW) and installer (SEEN) name different
# versions changes nothing. The same mismatch at a later check is recorded as waiting since the
# first, for the Home's problems; an update that goes through clears it.
release_waiting() {
  local waiting="$home_dir/update.waiting" seen="$1 $2 $3"
  echo 'The release is still being published (its recipe and its images name different releases): not updating now; the next check tries again.'
  if [[ -f $waiting && $(sed -n 2p "$waiting") == "$seen" ]]; then
    record_update_result waiting "$1" "$2" "$(head -1 "$waiting")"
  else
    printf '%s\n%s\n' "$(date -u +'%Y-%m-%dT%H:%M:00Z')" "$seen" > "$waiting" ||
      echo 'The waiting release could not be noted.' >&2
  fi
}

# release_identity SELECTOR RECIPE_SHA: a release named by its images and its installer.
release_identity() { { cat "$1"; printf '%s\n' "$2"; } | digest; }

# failed_line RELEASE IDENTITY [REASON] [AT]: the line the next update reads.
failed_line() { printf '%s %s %s%s\n' "${1##*/}" "$2" "${4:-$(date -u +'%Y-%m-%dT%H:%M:00Z')}" "${3:+ $3}"; }

# remember_failed RELEASE [REASON]: a release that failed its gate here, or that the operator
# rolled back from (went-back), is not tried again by itself, until another release commits. One
# line each ("ID IDENTITY SINCE [REASON]"): the directory of its first failure stays, with the
# dump taken before it.
remember_failed() {
  local memory="$home_dir/update.failed" identity
  identity=$(release_identity "$(release_named "$1")" "$(cat "$1/recipe.sha256" 2>/dev/null)")
  [[ -z $(failed_release "$identity") ]] || return 0
  { [[ ! -f $memory ]] || cat "$memory"; } > "$memory.new" &&
    failed_line "$1" "$identity" "${2:-}" "${offered_at:-}" >> "$memory.new" &&
    publish_file "$memory.new" "$memory" ||
    echo 'The failed release could not be remembered: the next check tries it again.' >&2
}

# failed_release IDENTITY: the line that remembers that release, if any.
failed_release() { awk -v id="$1" '$2 == id { print; exit }' "$home_dir/update.failed" 2>/dev/null || :; }

# Rejected releases can leave too little room to fetch the one that fixes them.
# Use the same disk and budget as room_for_release, but bound this advisory
# check because the updater still holds the Home lock.
warn_next_update_space() {
  local root free need
  root=$(timeout 5 docker info --format '{{.DockerRootDir}}' 2>/dev/null) && [[ $root == /* ]] &&
    free=$(timeout 5 df -Pm -- "$root" 2>/dev/null | awk 'NR == 2 { print $4 }') && [[ $free =~ ^[0-9]+$ ]] ||
    return 0
  need=$(release_image_mib)
  ((free >= need)) && return 0
  echo "Docker's disk has $free MiB free. The next update with new images needs $need MiB." >&2
  printf 'Ask the operator to expand the filesystem containing %q. Keep images, releases and backups for recovery.\n' "$root" >&2
}

# main_state: how this Home's main unit stands: active; inactive (a person stopped it); failed (its
# last start failed). A Home without systemd counts as active.
main_state() {
  local state=''
  [[ -d /run/systemd/system || -n ${OPENSTEER_HOME_UNIT_DIR:-} ]] || { echo active; return; }
  state=$(systemctl show --property ActiveState --value "$(installed_unit_prefix).service" 2>/dev/null) || state=''
  case $state in inactive | failed) echo "$state" ;; *) echo active ;; esac
}

# A matching feed (including a 304) says nothing about the first live start
# after a migration. Keep its result until the whole Home is healthy. Older
# updaters left only the dump and the failed result, without the cause.
settled() {
  local failure="$from/start.failed" previous='' at='' cause=local
  if [[ -s $failure ]]; then
    read -r previous at cause < "$failure" || return 1
  elif [[ -s $from/database.dump ]]; then
    read -r previous at < <(jq -r --arg version "$1" '
      select(.result == "failed" and .toVersion == $version and .fromVersion) |
      "\(.fromVersion) \(.at)"' "$home_dir/last-update.json" 2>/dev/null) || previous=''
  fi
  if [[ -n $previous ]]; then
    if ! pod_healthy "$(pod_snapshot)"; then
      record_update_result failed "$previous" "$1" "$at" "$cause"
      fail "Home $1 is current but has not started cleanly. Its database has been kept."
    fi
    rm -f -- "$from/database.dump" "$failure" || return 1
  fi
  [[ $(jq -r '"\(.result) \(.toVersion)"' "$home_dir/last-update.json" 2>/dev/null) == "updated $1" ]] ||
    record_update_result updated '' "$1"
}

note_update_check() {
  printf '%s %s %s\n' "${1##*/}" "$2" "$(update_result_id)" > "$home_dir/update.recorded" ||
    fail 'The update could not be noted. Nothing was changed.'
}

confirm_release() {
  # This build only gets one automatic stop. Give a missing answer one
  # more chance, but honor a changed or held release immediately.
  if ! ask_account release-feed "$manifest.check"; then
    [[ ${1:-} == after-trial ]] && sleep 2 && ask_account release-feed "$manifest.check" || return 1
  fi
  jq -e --slurpfile release "$manifest" --slurpfile recipe "$manifest.recipe" '
    (.release | {version, images}) == $release[0] and .recipe == $recipe[0]
  ' "$manifest.check" >/dev/null
}

# Each side publishes its own marker before checking the other. If the checks
# overlap both can defer, but neither can start after seeing the other's marker.
idle_update() {
  local out='' status=0
  out=$(compose exec -T host sh -ec '
    cd "${OPENSTEER_HOST_DATA_DIR:-/var/lib/opensteer}"
    if [ "$1" = installed ]; then rm -f idle-update-wanted; exit; fi
    if [ "$1" = finished ]; then rm -f idle-updating; exit; fi
    if [ "$1" = scheduled-update ]; then
      # With no quiet hour in three days it goes on at any hour, as on every other Home.
      if ! { test -s idle-update-until && test "$(cat idle-update-until)" -gt "$(date -u +%s)"; } &&
        [ -z "$(find idle-update-wanted -mmin +4320 2>/dev/null)" ]; then
        [ -e idle-update-wanted ] || touch idle-update-wanted
        printf "%s\n" "opensteer-idle-defer"
        exit 75
      fi
    fi
    touch idle-updating
    if [ -e idle-sleep ]; then
      rm -f idle-updating
      printf "%s\n" "opensteer-idle-defer"
      exit 75
    fi
  ' sh "$1") || status=$?
  if ((status == 0)); then return 0; fi
  if ((status == 75)) && [[ $out == opensteer-idle-defer ]]; then return 75; fi
  # A stopped or crashing Host cannot answer the window check; let the update repair it.
  return 0
}

# update_home [MANIFEST.json]: the Home's next release, prepared whole in its own directory beside
# the running one (nothing outside it is written), then switched to by cutover.
update_home() (
  [[ $# -le 2 ]] || fail "Usage: opensteer-home update [MANIFEST.json]"
  local idle_marked=false idle_configured=false
  local offered_at='' stopped_trial=false
  local feed old_version new_version bundle_version change identity remembered since why first unit pod offline=1 old_suffix='' pinned=false unwritten='The release could not be written. Nothing was changed.'
  if [[ -f "$home_dir/managed" ]]; then
    pinned=true
    [[ $# == 1 ]] || fail 'Managed Homes update only to the release their Opensteer account names.'
  fi
  if $pinned && grep -Eq "^OPENSTEER_IDLE_HOME=['\"]?(dep_|all['\"]?$)" "$home_dir/config.env"; then
    idle_configured=true
    # The release lock belongs to us. Clean up after an updater killed before its EXIT trap.
    idle_update finished || :
  fi
  old_suffix=$(configured_app_host_suffix 2>/dev/null || :)
  from=$(current_release) || fail 'This Home has no current release.'
  old_version=$(sed -n 's/^OPENSTEER_HOME_VERSION=//p' "$from/images.env")
  # One switch at a time: a switch the last start could not finish is finished first.
  [[ ! -e "$home_dir/update.pending" ]] ||
    fail 'The last switch of releases is not finished yet; the next start finishes it. Nothing was changed.'
  to='' prepared=false
  manifest=$(mktemp "$home_dir/releases/.manifest.XXXXXX") ||
    fail 'The update could not start. Nothing was changed.'
  # Remember where the check started until it has a result. A successful check
  # with no switch (e.g. a 304) need not write another result.
  trap 'if (($? == 0)) && ! $prepared; then : > "$home_dir/update.recorded"; fi
        if $idle_marked; then idle_update finished || :; fi
        rm -f -- "$manifest"*; if ! $prepared && [[ -n $to ]]; then prune_releases "$to"; fi' EXIT
  note_update_check "$from" "$old_version"
  if [[ $# == 2 ]]; then
    cp -- "$2" "$manifest" || fail 'The release manifest could not be read. Nothing was changed.'
  elif $pinned; then
    # Its account names the whole release: version, image digests and recipe. Whoever serves a
    # manifest or an installer cannot choose what a managed Home runs.
    local tag='' feed_status=0
    if [[ $1 == scheduled-update ]]; then tag="$from/feed.etag"; fi
    managed_release "$manifest" "$manifest.recipe" "$tag" || feed_status=$?
    if ((feed_status == 3)); then
      settled "$old_version"
      return
    fi
    ((feed_status == 0)) ||
      fail 'The Opensteer account named no release for this Home: not updating now; the next check tries again.'
    rm -f -- "$from/feed.etag"
  else
    feed=$(configured_feed) || fail "This Home's update feed could not be read from config.env."
    if [[ -z $feed ]]; then
      if [[ $1 == scheduled-update ]]; then
        echo 'No update feed is set; nothing to check.'
        return 0
      fi
      fail "Set OPENSTEER_HOME_RELEASE_MANIFEST_URL='https://…' in config.env or supply a release manifest."
    fi
    fetch_manifest "$feed" "$manifest" ||
      fail 'The release manifest could not be fetched. Nothing was changed.'
  fi
  if ! $pinned; then release_recipe "$manifest" "$manifest.recipe"; fi
  release_to_env "$manifest" "$manifest.env" "$pinned"
  new_version=$(sed -n 's/^OPENSTEER_HOME_VERSION=//p' "$manifest.env")
  # A release is its version, its image digests and its recipe together.
  change=$(release_change "$(release_named "$from")" "$manifest.env")
  case $change in
    same)
      if [[ ! -s "$manifest.recipe" || $(jq -r .sha256 "$manifest.recipe") == "$(cat "$from/recipe.sha256" 2>/dev/null)" ]]; then
        rm -f -- "$home_dir/update.waiting"
        if [[ $(configured_app_host_suffix 2>/dev/null || :) != "$old_suffix" && $(main_state) == active ]]; then
          start_pod || fail 'The Home could not restart with its updated app host suffix.'
        fi
        echo "Already on this release ($old_version)."
        settled "$old_version" || return 1
        # Only this installed release, once fully checked, can skip the same answer for an hour.
        if [[ -s "$manifest.etag" ]]; then mv -f -- "$manifest.etag" "$from/feed.etag" || :; fi
        return 0
      fi
      echo "Same images, another recipe: updating the recipe of $new_version."
      ;;
    rebuild) echo "Same version, different build: updating $new_version." ;;
    newer) echo "Updating from $old_version to $new_version." ;;
    older)
      if [[ $1 == scheduled-update ]]; then
        record_update_result feed-older "$old_version" "$new_version"
        fail "The feed's release $new_version is older than the running $old_version: older: refused."
      fi
      echo "Release $new_version is older than the running $old_version: updating, as asked by hand."
      ;;
  esac

  if $idle_configured; then
    local idle_status=0
    idle_update "$1" || idle_status=$?
    if ((idle_status == 75)); then
      echo "Waiting for a quiet update window."
      return 0
    fi
    idle_marked=true
  fi

  # shellcheck source=deploy/home/backup.sh
  source "$release_dir/backup.sh"
  # A release that failed its gate here waits for the next one, or the operator's `update --retry`.
  identity=$(release_identity "$manifest.env" "$(if [[ -s "$manifest.recipe" ]]; then jq -r .sha256 "$manifest.recipe"; else cat "$from/recipe.sha256" 2>/dev/null; fi)")
  if $pinned && [[ -s $home_dir/update.trial.wait || ${retry_failed:-false} == true ]]; then
    # shellcheck source=deploy/home/update-trial.sh
    source "$release_dir/update-trial.sh"
    if trial_needs_stop "$identity"; then
      stopped_trial=true
    elif [[ ${retry_failed:-false} != true ]] && trial_paused "$identity" before-fetch; then
      echo "Waiting before trying this database copy again. Another release can still be installed."
      return 0
    fi
  fi
  remembered=$(failed_release "$identity")
  if [[ ${retry_failed:-false} != true && -n $remembered ]]; then
    read -r _ _ since why <<< "$remembered"
    if [[ $why == went-back ]]; then
      echo "You went back from $new_version on ${since%%T*}: waiting for the next one (sudo opensteer-home update --retry installs it again)."
    else
      echo "Release $new_version did not start here: waiting for the next one (sudo opensteer-home update --retry tries it again)."
    fi
    record_update_result not-retried "$old_version" "$new_version" "$since" "${why:-local}"
    return 0
  fi
  pod=$(pod_state) || fail 'Docker could not say whether this Home runs. Nothing was changed.'
  if [[ $change == same ]]; then room_for_release; else room_for_release images; fi ||
    fail 'There is not enough room on this machine for the release. Nothing was changed.'
  to=$(new_release "$new_version") || fail "$unwritten"
  if [[ -s "$manifest.recipe" ]]; then
    fetch_recipe "$(jq -r .url "$manifest.recipe")" "$(jq -r .sha256 "$manifest.recipe")" "$to" "$pinned" ||
      fail "The release's recipe could not be used. Nothing was changed."
    # The recipe and the images are published apart; they are one release only when both name it
    # (the installer's version file and the images' stamps come from the same build).
    bundle_version=$(cat "$to/version")
    if [[ $bundle_version != "$new_version" ]]; then
      release_waiting "$old_version" "$new_version" "$bundle_version"
      return 0
    fi
    jq -r .sha256 "$manifest.recipe" > "$to/recipe.sha256" || fail "$unwritten"
  else
    # A release that names no recipe runs the running one's, copied whole into its directory.
    for name in "${release_files[@]}" version recipe.sha256; do
      if [[ -f "$from/$name" ]]; then cp -p -- "$from/$name" "$to/$name" || fail "$unwritten"; fi
    done
    echo 'This release names no recipe: only its images are updated; the recipe was not updated.'
  fi
  mv -- "$manifest.env" "$to/images.env" || fail "$unwritten"
  rm -f -- "$home_dir/update.waiting"
  # The way back is on this machine before anything stops: every image the running release runs.
  images_present || fail "The running release's images are not all on this machine for a rollback. Nothing was changed."
  # The release readies itself with its own code: its images, sandbox policies and units.
  local preparation
  while true; do
    OPENSTEER_HOME_STOPPED_TRIAL=$stopped_trial OPENSTEER_HOME_OFFERED_AT=$offered_at \
      OPENSTEER_HOME_RETRY=${retry_failed:-false} run_release "$to" release-prepare && break
    preparation=$?
    if [[ $preparation == 77 && $pinned == true ]]; then
      if [[ ${retry_failed:-false} == true && $stopped_trial == false ]] && trial_needs_stop "$identity" refused; then
        # The live attempt published "waiting", closing the first record.
        # A cut during the stopped attempt needs its own result.
        note_update_check "$from" "$old_version"
        stopped_trial=true
        continue
      fi
      return 0
    elif [[ $preparation == 78 && $pinned == true ]]; then
      remember_failed "$to" release
      record_update_result failed "$old_version" "$new_version" "$offered_at" release
      warn_next_update_space
    elif [[ $preparation == 75 && $pinned == true ]]; then
      record_update_result failed "$old_version" "$new_version" "$offered_at" local
      fail 'The new Home could not be tried here. Nothing was stopped. The next check tries again.'
    fi
    fail 'The release could not be prepared. Nothing was changed.'
  done
  if [[ $pod == running ]] && same_migrations "$to"; then
    snapshot_for_update "$to" || fail 'The database could not be dumped before the update. Nothing was changed.'
    offline=0
  elif [[ $pod == running && -f $home_dir/personal-linux && $stopped_trial == false ]]; then
    # Warm the disk cache while the Home can still answer. Only the fresh,
    # durable copy taken after the last writer stops is used for recovery.
    postgres_tool pg_dump --file=/dev/null --lock-wait-timeout=2s || :
  fi
  # A release can be held while its images are being pulled or its database copy is made.
  # Ask again before stopping anything, including for a rebuild of the same version.
  if $pinned; then
    confirm_release ||
      fail 'The Opensteer account did not confirm this release. Nothing was stopped.'
  fi
  # After the pull, either release still needs room for new containers and their logs.
  room_on_docker_disk 512 || fail 'There is not enough room to switch releases. Nothing was stopped.'
  # An online dump is already in place. Check again before stopping for one.
  if ((offline)); then
    room_for_release || fail 'There is not enough room for the database copy. Nothing was stopped.'
  fi
  if [[ $pod != running || $offline != 1 ]]; then stopped_trial=false; fi
  # A Run can start during the pull. Check again just before committing to a stop.
  if $stopped_trial && [[ ${retry_failed:-false} != true ]] && ! trial_needs_stop "$identity"; then
    echo 'Waiting for a quiet moment to try this update.'
    return 0
  fi
  prepared=true
  # A Home a person stopped is switched and left stopped; one whose start failed is started through
  # its main unit afterwards.
  unit=$(main_state)
  local status=0
  OPENSTEER_HOME_UPDATING=$offline cutover "$from" "$to" || status=$?
  case $status in
    0 | 4)
      # A rename can succeed but fail to sync. Make the decision durable before serving.
      local start_status=0
      if sync "$home_dir"; then own_home "$unit" || start_status=$?; else start_status=1; fi
      if ((start_status)) || [[ $unit == failed ]]; then
        why=local
        if [[ $unit != inactive ]]; then
          if [[ $unit == active && $start_status == 6 ]] && $pinned; then why=unconfirmed; fi
          since=${offered_at:-$(date -u +'%Y-%m-%dT%H:%M:00Z')}
          printf '%s %s %s\n' "$old_version" "$since" "$why" > "$to/start.failed.new" &&
            publish_file "$to/start.failed.new" "$to/start.failed" ||
            echo 'The failed start could not be noted for the next check.' >&2
        fi
        # systemctl --no-block queues the start behind our lock. Leave the
        # result for maintenance after startup, or the next scheduled check.
        if ((start_status == 0 && status == 0)); then
          refresh_units || echo 'The next start will refresh the units.' >&2
          echo "Home $new_version is current. Waiting for its service to start."
          return 0
        fi
        record_update_result failed "$old_version" "$new_version" "${since:-}" "$why"
        fail "Home $new_version is current but did not start cleanly. It may have taken work. Keep its database and fix this release or install a newer one."
      fi
      if $idle_configured; then idle_update installed || :; fi
      echo "Updated Home to $new_version."
      if ((status == 4)); then
        record_update_result updated "$old_version" "$new_version"
        fail 'What follows the switch could not be finished; the next start finishes it, and no update runs until then.'
      fi
      # A stopped Home stays down. After a failed start, systemd starts it asynchronously.
      # Keep both copies until an update of a running Home confirms a healthy start.
      if [[ $pod == running && $unit == active ]]; then
        rm -f -- "$to/database.dump" "$from/database.dump" ||
          echo 'A database copy from a successful update could not be removed.' >&2
      fi
      refresh_units || echo "The new release's units could not be written yet: the next start writes them." >&2
      record_update_result updated "$old_version" "$new_version"
      ;;
    1 | 5 | 6)
      why=''
      if ((status != 5)); then
        printf '%s\n' "Home $new_version did not pass its check. Restoring $old_version." >&2
      else
        printf '%s\n' "The switch to $new_version failed before it was made. Restoring $old_version." >&2
      fi
      if own_home "$unit"; then
        if ((status == 5)); then
          record_update_result failed "$old_version" "$new_version"
          warn_next_update_space
          fail "The update failed and was undone; the next check tries it again."
        fi
        # Count the candidate's failure only if the same Home started again.
        # The remembered reason is also what every later check will send.
        if ((status == 6)) && [[ $unit == active ]]; then why=unconfirmed; fi
        remember_failed "$to" "$why"
        read -r first _ since _ < <(failed_release "$identity") || since=$offered_at
        record_update_result rolled-back "$old_version" "$new_version" "$since" "${why:-local}"
        warn_next_update_space
        if [[ -s "$home_dir/releases/${first:-${to##*/}}/database.dump" ]]; then
          fail "The update was rolled back. This release is not tried again by itself; the database dump taken before its first attempt is kept in $home_dir/releases/${first:-${to##*/}}/database.dump until another release updates this Home."
        fi
        fail 'The update was rolled back. This release is not tried again by itself.'
      fi
      ((status == 5)) || remember_failed "$to"
      record_update_result failed "$old_version" "$new_version"
      fail "The update failed, and $old_version did not start again (sudo opensteer-home logs host)."
      ;;
    2)
      prune_releases "$to"
      fail 'The update could not be recorded. Nothing was changed.'
      ;;
    *)
      record_update_result failed "$old_version" "$new_version"
      fail "The update failed, and going back to $old_version is not finished: the next start finishes it."
      ;;
  esac
)

# rollback_home: the way back after a committed release turns out bad (opensteer-home rollback):
# `previous` becomes current by the same switch an update makes, once its images are known to be
# here, and the release left is remembered as one that failed here, so no timer installs it again.
# Never automatic: the database is as the bad release migrated it, and going back is a person's
# decision.
rollback_home() (
  local back from unit identity status=0
  [[ ! -e "$home_dir/update.pending" ]] || fail 'The last switch of releases is not finished yet; the next start finishes it.'
  back=$(readlink -- "$home_dir/previous") && [[ $back =~ ^releases/[a-zA-Z0-9._-]+$ && -d "$home_dir/$back" ]] ||
    fail 'This Home has no previous release to go back to.'
  release_dir=$home_dir/$back images_present ||
    fail "The previous release's images are not all on this machine. Nothing was changed."
  from=$(current_release) || exit
  unit=$(main_state)
  # A restart can finish the switch without ever returning here. Give it the same record.
  identity=$(release_identity "$(release_named "$from")" "$(cat "$from/recipe.sha256" 2>/dev/null)") || exit
  cutover "$from" "$home_dir/$back" "$(failed_line "$from" "$identity" went-back)" || status=$?
  case $status in
    0 | 4)
      echo "Back on the previous release ($(sed -n 's/^OPENSTEER_HOME_VERSION=//p' "$home_dir/$back/images.env"))."
      own_home "$unit" || echo 'The previous release is current but did not start: the next start starts it.' >&2
      ((status == 0)) || fail 'What follows the switch could not be finished; the next start finishes it.'
      refresh_units || echo "This Home's units could not be refreshed; the next start tries again." >&2
      ;;
    1 | 5)
      if own_home "$unit"; then fail 'The previous release did not pass its check; this one runs again.'; fi
      fail 'The previous release did not pass its check, and this one did not start again.'
      ;;
    2) fail 'The switch could not be recorded. Nothing was changed.' ;;
    *) fail 'The previous release did not pass its check; the next start puts this one back.' ;;
  esac
)
