#!/usr/bin/env bash
if [[ ${1:-} == --help || ${1:-} == -h ]]; then
  printf '%s\n' 'Usage: bash deploy/home/install-scheduler.sh HOME_DIR [UNIT_PREFIX]' \
    'Installs the Home systemd service and its update, backup and maintenance timers.'
  exit 0
fi
set -euo pipefail
home_dir=$1
unit_dir=${OPENSTEER_HOME_UNIT_DIR:-/etc/systemd/system} # Set only by tests.
unit=${2:-opensteer-home}
# The units run the Home's current release (`current`), so an ordinary release changes none of
# them. A release's own check writes them into a staging directory only, to read them.
check=${OPENSTEER_HOME_UNITS_CHECK:-}
staged=$check
if [[ -z $check ]]; then
  staged=$(mktemp -d)
  trap 'rm -rf -- "$staged"' EXIT
fi
command="$home_dir/current/opensteer-home"
unit_env=''
if [[ -f "$home_dir/boot/options.env" ]]; then unit_env="EnvironmentFile=$home_dir/boot/options.env"; fi
cat > "$staged/$unit.service" <<UNIT
[Unit]
Description=Opensteer Home
PartOf=docker.service
Requires=docker.service
After=docker.service network-online.target
Wants=network-online.target

[Service]
Type=oneshot
RemainAfterExit=yes
Restart=on-failure
RestartSec=10s
TimeoutStartSec=0
TimeoutStopSec=180
Environment=OPENSTEER_HOME_DIR=$home_dir
$unit_env
ExecStart=$command start
ExecStop=$command stop

[Install]
WantedBy=multi-user.target
UNIT

timers=()
# Every Home has an update timer from install: a managed Home asks its account for its release at
# each check; a Home with no feed at all checks nothing.
# Managed Cloud Computers use provider snapshots, so only self-hosted Homes
# install the host-level restic backup timer.
tasks=(update maintain)
if [[ ! -f "$home_dir/managed" ]]; then tasks=(update backup maintain); fi
for task in "${tasks[@]}"; do
  timers+=("$unit-$task.timer")
  case $task in
    update) calendar=hourly ;;
    backup) calendar=daily ;;
    maintain) calendar='' ;;
  esac
  # Backups and maintenance need the Home started; an update does not: a Home that is down can still
  # take the release that fixes it.
  requisite="Requisite=$unit.service"
  if [[ $task == update ]]; then requisite=''; fi
  # Maintenance keeps running, waiting for what needs it. It ends before the Home stops (PartOf with
  # After), so a Home a person or Docker's own restart stops is not seen as one that failed.
  type=oneshot
  if [[ $task == maintain ]]; then type=exec requisite+=$'\n'"PartOf=$unit.service"; fi
  cat > "$staged/$unit-$task.service" <<UNIT
[Unit]
Description=Opensteer Home $task
$requisite
After=$unit.service

[Service]
Type=$type
Environment=OPENSTEER_HOME_DIR=$home_dir
$unit_env
ExecStart=$command scheduled-$task
UNIT
  timer="OnCalendar=$calendar
Persistent=true"
  # A fleet on one feed takes a release over a quarter of an hour, not all at :00; each Home keeps
  # its own fixed offset, so it still checks once an hour.
  if [[ $task == update ]]; then timer+=$'\nRandomizedDelaySec=15min\nFixedRandomDelay=true'; fi
  # Starts maintenance after a boot, and again after a pass that failed or a stop of the Home.
  if [[ $task == maintain ]]; then
    timer='OnBootSec=30s
OnUnitInactiveSec=15s
AccuracySec=1s'
  fi
  cat > "$staged/$unit-$task.timer" <<UNIT
[Unit]
Description=Schedule Opensteer Home $task

[Timer]
$timer

[Install]
WantedBy=timers.target
UNIT
done
[[ -z $check ]] || exit 0

# Only the Home in the default directory owns the command on the path: a link to its current one.
if [[ $unit == opensteer-home && $home_dir == /etc/opensteer-home && $(readlink /usr/local/bin/opensteer-home || true) != "$command" ]]; then
  ln -sfn -- "$command" /usr/local/bin/opensteer-home.new
  mv -fT -- /usr/local/bin/opensteer-home.new /usr/local/bin/opensteer-home
fi
# A unit is written only where it differs from the installed one, beside itself and renamed into
# place: an interruption leaves the old unit or the new one, never an empty one a reboot would load.
changed=false fresh=()
for file in "$staged"/*; do
  name=${file##*/}
  cmp -s -- "$file" "$unit_dir/$name" && continue
  # A unit that was not there cannot have been disabled by a person: it is enabled below.
  if [[ ! -e "$unit_dir/$name" && ( $name == "$unit.service" || $name == *.timer ) ]]; then fresh+=("$name"); fi
  install -m 0644 -- "$file" "$unit_dir/$name.new"
  sync "$unit_dir/$name.new"
  mv -f -- "$unit_dir/$name.new" "$unit_dir/$name"
  changed=true
done
# systemd reloads what changed, or what it has not loaded as written; a query that fails counts as
# not loaded.
for file in "$staged"/*; do
  [[ $(systemctl show --property NeedDaemonReload --value "${file##*/}" 2>/dev/null) == no ]] || changed=true
done
if $changed; then
  sync "$unit_dir"
  systemctl daemon-reload
fi
# Managed Homes retired the host-level restic backup timer in favour of provider snapshots:
# disable and remove any leftover backup units installed by an earlier release.
if [[ -f "$home_dir/managed" ]]; then
  removed_backup=false
  if [[ -f "$unit_dir/$unit-backup.timer" ]]; then
    systemctl disable --now "$unit-backup.timer" 2>/dev/null || true
    rm -f -- "$unit_dir/$unit-backup.timer"
    removed_backup=true
  fi
  if [[ -f "$unit_dir/$unit-backup.service" ]]; then
    rm -f -- "$unit_dir/$unit-backup.service"
    removed_backup=true
  fi
  if $removed_backup; then
    sync "$unit_dir"
    systemctl daemon-reload
  fi
fi
# The units are enabled at the Home's first scheduling, which units.enabled marks: from then on a
# unit a person disabled stays disabled, and only a unit written where there was none is enabled.
# An interrupted first scheduling enables them all again.
if [[ ! -e "$home_dir/units.enabled" ]]; then
  systemctl enable "$unit.service" "${timers[@]}"
  touch "$home_dir/units.enabled"
elif ((${#fresh[@]})); then
  systemctl enable "${fresh[@]}"
fi
# Each enabled timer runs: an interrupted start leaves one enabled and stopped. A query that fails
# counts as stopped.
for name in "${timers[@]}"; do
  if systemctl is-enabled --quiet "$name" 2>/dev/null && ! systemctl is-active --quiet "$name" 2>/dev/null; then
    systemctl start "$name"
  fi
done
