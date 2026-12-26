#!/usr/bin/env bash
# Verbatim recovery from deploy/home/common.sh at 532000bbed. Keep this older reader unchanged.
# shellcheck disable=SC2154
stop_switch() { compose down --remove-orphans && rm -f -- "$home_dir/update.pending" && sync "$home_dir"; }

# finish_switch: after a commit the release before stays as `previous`, the way back, with its dump;
# older ones go with their images. None of it undoes the commit; until it is done, no other switch
# starts, and the next start tries it again.
finish_switch() {
  local pending="$home_dir/update.pending" from to
  [[ -f $pending ]] || return 0
  read -r from to < "$pending" && [[ -d "$home_dir/releases/$from" ]] &&
    switch_link "releases/$from" "$home_dir/previous" || return
  rm -f -- "$home_dir/update.failed"
  prune_releases
  rm -f -- "$pending" && sync "$home_dir"
}

# recover_switch: a switch a stop left halfway, decided by `current` alone: FROM goes back, TO finishes.
recover_switch() {
  local pending="$home_dir/update.pending" from to current
  [[ -e $pending || -L $pending ]] || return 0
  current=$(current_release) || return
  read -r from to < "$pending" || from=''
  case ${current##*/} in
    "$to") finish_switch || echo 'The last update is made; what follows it is finished at the next start.' >&2 ;;
    "$from")
      stop_switch || return
      echo 'An update stopped before it switched releases: the Home runs its previous release.' ;;
    *) recovery_needs_operator "$pending" ;;
  esac
}
