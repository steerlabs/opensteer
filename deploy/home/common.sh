#!/usr/bin/env bash
set -euo pipefail
umask 077
home_dir=${OPENSTEER_HOME_DIR:-/etc/opensteer-home}
unset release_env volume_env stage_project compose_adopt
services=(host gateway runner browser-runtime browser-egress channel-runtime)
# Backup and release helpers run outside Compose. Keep the same log limits as compose.yaml.
docker_log_options=(--log-driver json-file --log-opt max-size=20m --log-opt max-file=3)
default_home_dir=/etc/opensteer-home
# A Home keeps each release whole in its own directory, releases/<id>: these files (the installer
# bundles exactly these, beside its version), the release's image selector (images.env), its
# sandbox policies and the database dump taken before it. `current` names the one the Home runs.
# The Home's own state (config.env, volumes.env, secrets, backups, results) lives beside
# releases/, never in it. The packager, the installer and an update all read this one list.
release_files=(install.sh managed-boot.sh managed-adopt.sh managed-adopt.py install-managed-unit.sh common.sh firewall.sh backup.sh update.sh update-trial.sh machine-status.sh opensteer-home install-scheduler.sh compose.yaml compose.egress.yaml compose.apparmor.yaml compose.ipv6.yaml compose.bbr.yaml compose.managed.yaml compose.local-runner.yaml compose.local-browser.yaml compose.personal-linux.yaml compose.own-browser.yaml compose.adopt.yaml)
# The release this code belongs to: its own directory.
release_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
fail() { printf '%s\n' "$*" >&2; exit 1; }

lock_home() {
  exec 9>"$home_dir/operation.lock"
  flock -x 9
}

# The kernel's own list decides: where a module is barred, modprobe can say yes and load nothing.
kernel_has_bbr() {
  local list=/proc/sys/net/ipv4/tcp_available_congestion_control
  grep -qsw bbr "$list" || { modprobe -q tcp_bbr 2>/dev/null && grep -qsw bbr "$list"; }
}

# A Cloud Computer whose Account gave it a browser of its own (install.sh), beside the Home. Only
# where its agents run on a Linux computer of their own: beside a Runner there is no room for it.
runs_own_browser() {
  [[ -f "$home_dir/managed" && -f "$home_dir/personal-linux" && -f "$home_dir/own-browser" ]]
}

compose() {
  local project
  project=$(sed -n "s/^COMPOSE_PROJECT_NAME='\([^']*\)'$/\1/p" "$home_dir/config.env") || return
  local args=(--project-directory "$home_dir" --env-file "$home_dir/config.env"
    --env-file "${release_env:-$release_dir/images.env}" -f "$release_dir/compose.yaml")
  local apparmor='' oidc_path='' app_host_suffix=''
  if [[ -s "$home_dir/runner-apparmor.name" ]]; then
    apparmor=$(cat "$home_dir/runner-apparmor.name") || return
    args+=(-f "$release_dir/compose.apparmor.yaml")
  fi
  if [[ -f "$home_dir/ipv6.enabled" ]]; then args+=(-f "$release_dir/compose.ipv6.yaml"); fi
  # A Cloud Computer runs no browser of its own, and its services' limits come from the machine it
  # is on.
  local limits=() sized line
  if [[ -f "$home_dir/managed" ]]; then args+=(-f "$release_dir/compose.managed.yaml");
  else args+=(-f "$release_dir/compose.local-browser.yaml"); fi
  if [[ -f "$home_dir/personal-linux" ]]; then args+=(-f "$release_dir/compose.personal-linux.yaml");
  else args+=(-f "$release_dir/compose.local-runner.yaml"); fi
  if runs_own_browser; then args+=(-f "$release_dir/compose.own-browser.yaml"); fi
  if [[ " up create start restart run " == *" ${1:-} "* ]]; then
    # S3: validate once and pass through env -i so Host and the generated Caddyfile never disagree.
    app_host_suffix=$(configured_app_host_suffix) || return
    # Asked at every start: a container that asks for one the kernel lacks does not start at all.
    if kernel_has_bbr; then args+=(-f "$release_dir/compose.bbr.yaml"); fi
  fi
  if [[ -f "$home_dir/managed" ]]; then
    # Only what creates or starts containers needs this machine's limits: an operator can stop,
    # inspect, back up or uninstall a Home on any machine, so the rest gets placeholders that
    # are never applied.
    if [[ " up create start restart run " == *" ${1:-} "* ]]; then
      local runs=here browser=none
      if [[ -f "$home_dir/personal-linux" ]]; then runs=elsewhere; fi
      if runs_own_browser; then browser=own; fi
      # shellcheck disable=SC2046 # machine_size prints two numbers.
      sized=$(home_limits $(machine_size) "$runs" "$browser") || return
    else
      sized=$(home_limits_unused)
    fi
    while IFS= read -r line; do limits+=("$line"); done <<< "$sized"
  fi
  if [[ ! -f "$home_dir/managed" && -s "$home_dir/secrets/egress_url" ]]; then
    args+=(-f "$release_dir/compose.egress.yaml")
  fi
  if [[ -s "$home_dir/secrets/oidc_client_secret" ]]; then
    oidc_path=/run/secrets/oidc_client_secret
  fi
  # Last, so it overrides every layer above: the adoption tool's container has no network.
  if [[ ${compose_adopt:-} == true ]]; then args+=(-f "$release_dir/compose.adopt.yaml"); fi
  if [[ -n ${volume_env:-} ]]; then args+=(--env-file "$volume_env");
  elif [[ -f "$home_dir/volumes.env" ]]; then args+=(--env-file "$home_dir/volumes.env"); fi
  # Always named, so no release's own Compose files can move the Home to another project.
  args+=(--project-name "${stage_project:-${project:-opensteer-home}}")
  env -i PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin HOME=/root \
    OPENSTEER_HOME_RUNNER_APPARMOR="$apparmor" OPENSTEER_HOME_OIDC_CLIENT_SECRET_PATH="$oidc_path" \
    OPENSTEER_HOME_RELEASE_DIR="$release_dir" OPENSTEER_HOME_APP_HOST_SUFFIX="$app_host_suffix" \
    ${limits[@]+"${limits[@]}"} docker compose "${args[@]}" "$@"
}

# The services that run on this Home, one per line. A Cloud Computer's browser runs at the hosted
# browser service, so neither the Browser Runtime nor its egress proxy runs here
# (compose.managed.yaml scales both to zero). Nor does a Runner where the owner's own Linux computer
# runs the agents (compose.personal-linux.yaml). A Cloud Computer with a browser of its own runs both
# (compose.own-browser.yaml). Every Home still selects all six images.
running_services() {
  local service
  for service in "${services[@]}"; do
    if [[ -f "$home_dir/managed" && ( $service == browser-runtime || $service == browser-egress ) ]] &&
      ! runs_own_browser; then
      continue
    fi
    if [[ -f "$home_dir/personal-linux" && $service == runner ]]; then continue; fi
    printf '%s\n' "$service"
  done
}

# This machine's memory in MiB (what Linux reports as MemTotal) and its CPU count.
machine_size() {
  printf '%s %s\n' "$(awk '/^MemTotal:/ { print int($2 / 1024) }' /proc/meminfo)" "$(nproc)"
}

# clamp <value> <lowest> <highest>
clamp() { if (($1 < $2)); then echo "$2"; elif (($1 > $3)); then echo "$3"; else echo "$1"; fi; }

# home_limits <memory MiB> <cpus> [here|elsewhere]: the CPU and memory limit of each service that
# runs on a Cloud Computer's Home (no Browser Runtime or egress proxy runs here), where its Runs
# are on this machine too (the default) or on a computer of their own. The rule: the machine keeps
# an eighth of itself, at least 768 MiB, for the kernel, Docker, the system and the page cache, and
# every part's ordinary peak must fit beside that, the plugin engine's and one Run's (where there
# are any) at the same time included. On a machine short of that, the
# shortfall comes out of the kept room, said in one line at each start; a machine under
# machine_floor MiB, where the kept room would fall below 486 MiB, is of another class and is
# refused. A memory limit is a ceiling that stops a runaway, well above the part's ordinary peak,
# not a ration: the Runner's is what the machine has for it while the others are at their
# ordinary peaks and no plugin runs, so the limits together can be more than the machine. Should
# the plugin engine and the Runs outgrow that at once, the kernel ends the plugin engine or a Run
# first (each raises its own score: plugins/memory-pressure.ts, the Runner's launch wrapper) and
# never the Host or PostgreSQL (their oom_score_adj in compose.yaml). CPU limits are each
# service's ceiling of CPU time, not a reservation: none is above the machine's CPU count, and the
# Runner may use them all. Nothing counts Runs: the Runner runs as many at once as the person and
# their agents start, and the machine's memory is the only limit. Each Node process's V8 old space
# is three quarters of the room its container has for it while the container's other processes
# are at their ordinary peaks, so V8 collects before the kernel kills; the rest is its young
# generation, code and buffers. The Runner's own process is the exception: its container is the
# Runs' too, so its old space is a constant sized for the Runner itself.
#
# PostgreSQL grows with what the person has ever done, and its limit holds its page cache too.
# Where no Run is on the machine it has what the others leave, as the Runner has beside it;
# beside Runs it has an eighth. A quarter of the limit is its shared buffers, an eighth what it may
# use to build an index. It builds one alone, for each helper takes that much again: at 256 MiB, a
# year's messages indexed so beside 100 agents at work ended PostgreSQL (2026-12-24). Its
# connections follow the Host's pool (compose.yaml), not the memory: two processors serve no more.
#
# With a browser of its own (the fourth argument, own), the machine also keeps the browser's whole
# limit and its proxy's peak free: a browser fills what it is given, and PostgreSQL must never be
# what makes room for it. That takes a machine of the 8 GiB class.
home_limits() {
  local memory=$1 cpus=$2 runs=${3:-here} browser=${4:-none}
  local reserve budget ordinary postgres host gateway channel agents two
  # Ordinary peaks (MiB), measured on a scratch e2-medium Cloud Computer (3,908 MiB) on Nov 25,
  # cgroup v2 sampled every half second. The Host serving connected agents' browser and
  # computer_use calls (in-process worker threads): 324 (its node 346); the packaged Host 281 at
  # rest, 97 more for a first browser script and 80 for a first computer_use read: 460.
  local host_peak=460
  # Its plugin engine and that engine's workerd, in the Host's container while a plugin call runs:
  # 553 to 559 and 126 to 127 at the engine's start.
  local plugin_peak=680 workerd_peak=128
  local postgres_peak=110 channel_peak=100 gateway_peak=20
  # The Runner's own process and its supervisor: 131 MiB at rest, 152 at a Run's peak.
  local runner_itself=192
  # One Run of the person's own agents: OpenCode 1.18.32's engine peaked at 0.98 to 1.06 GiB of
  # anonymous memory in a garbage collector's sawtooth; allowed: that and half again. The other
  # engines are not measured yet (they need a sign-in). The floor below fits one beside the
  # others' peaks; it counts no Runs.
  local run_allowance=1536
  # The Runner's own V8 old space: about five times its measured peak, room for the event buffers
  # of many Runs at once, whatever the machine.
  local heap_runner=768
  # 3.5 GiB: half a GiB under the 4 GiB class, whose machines report 3.8 to 3.95 GiB (the kernel
  # and firmware keep the rest; Compute Engine's e2-medium reports 3,908), so only a smaller class
  # (2 or 3 GB) is refused, never the machine Opensteer sells after a kernel update.
  local machine_floor=3584
  # compose.yaml's limit for the Browser Runtime, and 128 for its egress proxy, which is not
  # measured yet. Compute Engine's 8 GiB machines report 7.6 GiB or more.
  local browser_room=0
  [[ $memory =~ ^[0-9]+$ ]] || fail "Invalid machine memory: $memory"
  case $runs in
    here) ;;
    elsewhere) run_allowance=0 runner_itself=0 ;;
    *) fail "Invalid place of the Runs: $runs" ;;
  esac
  case $browser in
    none) ;;
    own) browser_room=$((4096 + 128)) machine_floor=7168 ;;
    *) fail "Invalid browser: $browser" ;;
  esac
  if [[ ! $cpus =~ ^[0-9]+$ ]] || ((cpus < 1)); then fail "Invalid machine CPU count: $cpus"; fi
  # An eighth of the machine, at least 768 MiB: about 570 to 670 were in use outside the
  # containers, and the rest is page cache.
  reserve=$(clamp $((memory / 8)) 768 "$memory")
  ordinary=$((host_peak + plugin_peak + postgres_peak + channel_peak + gateway_peak + runner_itself +
    browser_room))
  ((memory >= machine_floor)) ||
    fail "This machine (${memory} MiB) is too small for a Cloud Computer's Home: it needs at least ${machine_floor} MiB."
  # Between the floor and the ordinary peaks, the kept room gives way: limits are ceilings, a Run
  # and a plugin call peaking together is the rare case, and the kernel's victim order keeps the
  # Home.
  local short=$((reserve + ordinary + run_allowance - memory))
  if ((short > 0)); then
    reserve=$((reserve - short))
    echo "This machine has ${short} MiB less than the Home's ordinary peaks; the system's reserve is ${reserve} MiB." >&2
  fi
  budget=$((memory - reserve))
  # Ceilings: about two and a half times or more each ordinary peak, and a share of a bigger
  # machine. The Host's holds its own peak and the plugin engine's together.
  postgres=$(clamp $((budget / 8)) 256 2048)
  if [[ $runs == elsewhere ]]; then
    postgres=$(clamp $((budget - host_peak - plugin_peak - channel_peak - gateway_peak - browser_room)) 256 4096)
  fi
  host=$(clamp $((budget / 8)) 1536 2048)
  gateway=$(clamp $((budget / 64)) 64 256)
  channel=$(clamp $((budget / 32)) 256 512)
  # The Runner and its Runs: what is left of the budget once the others are at their ordinary
  # peaks (the plugin engine's room too, while no plugin runs).
  agents=$((budget - host_peak - postgres_peak - channel_peak - gateway_peak))
  two=$(clamp 2 1 "$cpus")
  local heap_host=$(((host - plugin_peak) * 3 / 4))
  local heap_engine=$(((host - host_peak - workerd_peak) * 3 / 4))
  local heap_channel=$((channel * 3 / 4))
  printf '%s\n' \
    "OPENSTEER_HOME_HEAP_HOST=$heap_host" "OPENSTEER_HOME_HEAP_PLUGIN_ENGINE=$heap_engine" \
    "OPENSTEER_HOME_HEAP_RUNNER=$heap_runner" "OPENSTEER_HOME_HEAP_CHANNEL=$heap_channel" \
    "OPENSTEER_HOME_PG_SHARED_BUFFERS=$((postgres / 4))MB" \
    "OPENSTEER_HOME_PG_MAINTENANCE_MEMORY=$(clamp $((postgres / 8)) 64 1024)MB" \
    "OPENSTEER_HOME_PG_MAINTENANCE_HELPERS=0" \
    "OPENSTEER_HOME_LIMIT_POSTGRES_CPUS=$two" "OPENSTEER_HOME_LIMIT_POSTGRES_MEMORY=${postgres}m" \
    "OPENSTEER_HOME_LIMIT_HOST_CPUS=$two" "OPENSTEER_HOME_LIMIT_HOST_MEMORY=${host}m" \
    "OPENSTEER_HOME_LIMIT_GATEWAY_CPUS=1" "OPENSTEER_HOME_LIMIT_GATEWAY_MEMORY=${gateway}m" \
    "OPENSTEER_HOME_LIMIT_RUNNER_CPUS=$cpus" "OPENSTEER_HOME_LIMIT_RUNNER_MEMORY=${agents}m" \
    "OPENSTEER_HOME_LIMIT_CHANNEL_CPUS=1" "OPENSTEER_HOME_LIMIT_CHANNEL_MEMORY=${channel}m"
}

# Limits for a command that creates no container (down, stop, logs, config, pull, ...): Compose
# reads every file even then, so each variable is set, to a value nothing applies.
home_limits_unused() {
  local name
  for name in POSTGRES HOST GATEWAY RUNNER CHANNEL; do
    printf '%s\n' "OPENSTEER_HOME_LIMIT_${name}_CPUS=1" "OPENSTEER_HOME_LIMIT_${name}_MEMORY=64m"
  done
  printf '%s\n' "OPENSTEER_HOME_HEAP_HOST=64" \
    "OPENSTEER_HOME_HEAP_PLUGIN_ENGINE=64" "OPENSTEER_HOME_HEAP_RUNNER=64" "OPENSTEER_HOME_HEAP_CHANNEL=64"
}

publish_file() {
  sync "$1" && mv -f -- "$1" "$2" && sync "${2%/*}"
}

# A new result replaces the old file by rename. Its inode changes even when
# the clock moves backwards or the two reports have the same contents.
update_result_id() {
  local file="$home_dir/last-update.json"
  [[ -f $file ]] || return 0
  if [[ $OSTYPE == darwin* ]]; then stat -f '%i' "$file"; else stat -c '%i' "$file"; fi
}

durable_marker() {
  touch "$1" && sync "$1" && sync "${1%/*}"
}

recovery_needs_operator() {
  printf '%s recovery evidence is inconsistent. Leaving both sets in place; operator intervention is required.\n' "$1" >&2
  return 1
}

clean_retired_journal() {
  local journal=$1 retired="$1.retired"
  [[ -e $retired || -L $retired ]] || return 0
  [[ ! -e $journal && ! -L $journal && -d $retired && ! -L $retired ]] ||
    { recovery_needs_operator "$journal"; return 1; }
  sync "${journal%/*}" && rm -rf -- "$retired"
}

retire_journal() {
  mv -- "$1" "$1.retired" && clean_retired_journal "$1"
}

random_secret() { openssl rand -hex 32; }

save_secret() {
  local path=$1 tmp
  tmp=$(mktemp "${path}.XXXXXX") || return
  if ! { cat > "$tmp" && chmod 0444 "$tmp" && publish_file "$tmp" "$path"; }; then
    rm -f -- "$tmp"
    return 1
  fi
}

digest() { openssl dgst -sha256 -r | cut -d ' ' -f 1; }

valid_hostname() {
  local label
  [[ ${#1} -le 253 && $1 =~ ^[a-z0-9.-]+$ && $1 == *.* && $1 != .* && $1 != *. && $1 != *..* ]] || return 1
  local labels
  IFS=. read -ra labels <<< "$1"
  for label in "${labels[@]}"; do
    [[ $label =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]] || return 1
  done
  [[ $label =~ ^[a-z] ]]
}

# A lowercase DNS name with room for a 26-character base32 app key label plus its dot (<= 253).
valid_app_host_suffix() {
  [[ ${#1} -le 226 ]] && valid_hostname "$1"
}

# The app host suffix in config.env, quoted ('apps.example.com') or bare; empty when unset or empty.
# Rejects duplicate lines so Host and the generated Caddyfile can never disagree.
configured_app_host_suffix() {
  local matches count line status=0 value=''
  matches=$(grep -E '^[[:space:]]*[^#]*OPENSTEER_HOME_APP_HOST_SUFFIX' "$home_dir/config.env") || status=$?
  ((status <= 1)) || fail "config.env could not be read."
  ((status == 1)) && return 0
  count=$(printf '%s\n' "$matches" | wc -l)
  ((count == 1)) ||
    fail "config.env has multiple OPENSTEER_HOME_APP_HOST_SUFFIX lines; keep only one."
  line=$matches
  if [[ $line =~ ^OPENSTEER_HOME_APP_HOST_SUFFIX=\'([^\']*)\'$ ||
    $line =~ ^OPENSTEER_HOME_APP_HOST_SUFFIX=([^[:space:]\"\']*)$ ]]; then
    value=${BASH_REMATCH[1]}
    if [[ -z $value ]]; then return 0; fi
    valid_app_host_suffix "$value" ||
      fail "config.env has an invalid OPENSTEER_HOME_APP_HOST_SUFFIX: use a lowercase DNS name without scheme, leading dot or port."
    printf '%s\n' "$value"
    return
  fi
  fail "config.env has an OPENSTEER_HOME_APP_HOST_SUFFIX line this Home cannot read. Write it as OPENSTEER_HOME_APP_HOST_SUFFIX='apps.example.com'."
}

# render_caddyfile: prints the Caddyfile for this Home. With OPENSTEER_HOME_APP_HOST_SUFFIX unset
# or empty, it is byte-for-byte identical to deploy/home/Caddyfile. With a suffix set, it adds
# on-demand TLS backed by the loopback ask endpoint, strict SNI/Host matching, /internal/* 404s,
# X-Opensteer-App-Origin stripping on both public sites, and opensteer-ticket and opensteer-share
# log redaction.
render_caddyfile() {
  local suffix tls_block
  suffix=$(configured_app_host_suffix) || return
  if [[ -z $suffix ]]; then
    cat <<'CADDYFILE' || return
{
	admin off
	skip_install_trust
	log {
		format filter {
			fields {
				request>uri regexp "/v1/browser/connect/[^? ]+" /v1/browser/connect/REDACTED
			}
		}
	}
}

https://{$OPENSTEER_HOME_HOSTNAME} {
	import /etc/caddy/tls.caddy
	# Compress only public immutable web assets; API/RPC routes manage their own opt-in
	# compression in Host (`response-compression.ts`) to avoid secret length oracles.
	@static_assets path /assets/*
	encode @static_assets zstd gzip
	reverse_proxy 127.0.0.1:4310 {
		stream_close_delay 5m
	}
}
CADDYFILE
  else
    if [[ -f "$home_dir/tls.caddy" ]] && grep -qx 'tls internal' "$home_dir/tls.caddy"; then
      tls_block=$'\ttls {\n\t\tissuer internal\n\t\ton_demand\n\t}'
    else
      tls_block=$'\ttls {\n\t\ton_demand\n\t}'
    fi
    cat <<'CADDYFILE_TOP' || return
{
	admin off
	skip_install_trust
	on_demand_tls {
		ask http://127.0.0.1:4310/internal/app-certificate
	}
	servers {
		strict_sni_host on
	}
	log {
		format filter {
			fields {
				request>uri regexp "(/v1/browser/connect/)[^? ]+|([?&](?:opensteer-ticket|opensteer-share)=)[^&# ]*" "${1}${2}REDACTED"
				request>headers>Referer regexp "(/v1/browser/connect/)[^? ]+|([?&](?:opensteer-ticket|opensteer-share)=)[^&# ]*" "${1}${2}REDACTED"
			}
		}
	}
}

https://{$OPENSTEER_HOME_HOSTNAME} {
	import /etc/caddy/tls.caddy
	# Compress only public immutable web assets; API/RPC routes manage their own opt-in
	# compression in Host (`response-compression.ts`) to avoid secret length oracles.
	@static_assets path /assets/*
	encode @static_assets zstd gzip
	# The certificate question is the proxy's alone. It is the ONLY path withheld: the Home's own
	# routes under /internal/v1 (connected agents, Runners and devices that dial the Home) are part
	# of its public surface.
CADDYFILE_TOP
    render_app_proxy || return
    printf '\nhttps://*.%s {\n%s\n' "$suffix" "$tls_block" || return
    render_app_proxy || return
  fi
  cat <<'CADDYFILE_READY'

http://127.0.0.1:8080 {
	@direct_ready {
		path /ready
		not header X-Forwarded-For *
		not header X-Forwarded-Host *
		not header X-Forwarded-Proto *
		not header Forwarded *
	}
	handle @direct_ready {
		reverse_proxy 127.0.0.1:4310 {
			header_up -X-Forwarded-For
			header_up -X-Forwarded-Host
			header_up -X-Forwarded-Proto
			header_up -Forwarded
		}
	}
	handle {
		respond 404
	}
}
CADDYFILE_READY
}

# Both the Home and its apps close their site block with the same proxy rules.
render_app_proxy() {
  cat <<'CADDYFILE_PROXY'
	@certificate_question path /internal/app-certificate
	handle @certificate_question {
		respond 404
	}
	handle {
		reverse_proxy 127.0.0.1:4310 {
			header_up -X-Opensteer-App-Origin
			stream_close_delay 5m
		}
	}
}
CADDYFILE_PROXY
}

write_caddyfile() {
  local tmp
  tmp=$(mktemp "$home_dir/Caddyfile.XXXXXX") || return
  if ! { render_caddyfile > "$tmp" && chmod 0444 "$tmp" && publish_file "$tmp" "$home_dir/Caddyfile"; }; then
    rm -f -- "$tmp"
    return 1
  fi
}

public_address_resolution() {
  timeout 10s python3 -I - "$1" <<'PY'
import ipaddress
import re
import socket
import sys
from urllib.parse import urlsplit

try:
    url = sys.argv[1]
    if not re.fullmatch(r"https://[a-zA-Z0-9.:/_=%+-]{1,2040}", url):
        raise ValueError()
    parsed = urlsplit(url)
    host = parsed.hostname
    port = parsed.port if parsed.port is not None else 443
    if not host or not re.fullmatch(r"[a-z0-9.-]+", host) or port == 0:
        raise ValueError()
    if host.rstrip('.').endswith('.localhost') or host.rstrip('.') == 'localhost':
        raise ValueError()
    addresses = dict.fromkeys(ipaddress.ip_address(item[4][0]) for item in
                             socket.getaddrinfo(host, port, type=socket.SOCK_STREAM))
    if not addresses:
        raise ValueError()
    for address in addresses:
        if address.version == 6 and address.ipv4_mapped:
            address = address.ipv4_mapped
        if (not address.is_global or address.is_multicast or address.is_reserved or
                (address.version == 6 and (address.sixtofour or address.teredo or
                                           address.is_site_local))):
            raise ValueError()
    print(f"{host}:{port}:" + ",".join(f"[{ip}]" if ip.version == 6 else str(ip) for ip in addresses))
except (OSError, ValueError):
    sys.exit(1)
PY
}

# The feed address in config.env, quoted ('https://…') or bare; empty when there is none.
configured_feed() {
  local line pattern='https://[a-zA-Z0-9.:/_=%+-]+' status=0
  line=$(grep -m1 '^OPENSTEER_HOME_RELEASE_MANIFEST_URL=' "$home_dir/config.env") || status=$?
  ((status <= 1)) || fail "config.env could not be read."
  # No line: no feed; but the key written any other way is a line this Home cannot read.
  if ((status == 1)); then
    status=0
    grep -q 'OPENSTEER_HOME_RELEASE_MANIFEST_URL' "$home_dir/config.env" || status=$?
    ((status == 1)) && return 0
    ((status == 0)) || fail "config.env could not be read."
  fi
  if [[ $line =~ ^OPENSTEER_HOME_RELEASE_MANIFEST_URL=\'($pattern)\'$ ||
    $line =~ ^OPENSTEER_HOME_RELEASE_MANIFEST_URL=($pattern)$ ]]; then
    printf '%s\n' "${BASH_REMATCH[1]}"
    return
  fi
  fail "config.env has an OPENSTEER_HOME_RELEASE_MANIFEST_URL line this Home cannot read. Write it as OPENSTEER_HOME_RELEASE_MANIFEST_URL='https://…'."
}

# ask_account ROUTE ANSWER [PREVIOUS_TAG NEW_TAG]: GET a managed Home's own route on its Opensteer account
# (/v1/cloud-computers/<id>/<route>) with its OIDC client credentials, as the egress check does.
# A conditional GET returns 3 for an unchanged feed. For health, POST the update failure
# in the third argument instead and expect HTTP 204.
ask_account() {
  local route=$1 answer=$2 origin id client_id status conditional=false options=() expected=200
  origin=$(sed -n "s/^OPENSTEER_HOME_ACCOUNT_ORIGIN='\([^']*\)'$/\1/p" "$home_dir/config.env")
  id=$(sed -n "s/^OPENSTEER_HOME_MANAGED_ID='\([^']*\)'$/\1/p" "$home_dir/config.env")
  client_id=$(sed -n "s/^OPENSTEER_HOME_OIDC_CLIENT_ID='\([^']*\)'$/\1/p" "$home_dir/config.env")
  [[ $origin =~ ^https://[a-zA-Z0-9.-]+(:[0-9]+)?$ && $id =~ ^cc_[a-f0-9-]{36}$ &&
    $client_id =~ ^occ_[a-f0-9-]{36}$ && -s "$home_dir/secrets/oidc_client_secret" ]] || return
  if [[ $route == health ]]; then
    options=(--header 'Content-Type: application/json' --data "$3")
    expected=204
  elif [[ -n ${3:-} ]]; then
    options=(--etag-save "$4")
    if [[ -s $3 && -n $(find "$3" -mmin -60) ]]; then
      conditional=true
      options+=(--etag-compare "$3")
    fi
  fi
  status=$(printf 'user = "%s:%s"\n' "$client_id" "$(cat "$home_dir/secrets/oidc_client_secret")" |
    curl -q --config - --basic --silent --proto '=https' --tlsv1.2 \
      --connect-timeout 10 --max-time 20 --max-filesize 16384 \
      --output "$answer" --write-out '%{http_code} %header{date}' \
      ${options[@]+"${options[@]}"} -- "$origin/v1/cloud-computers/$id/$route") || return 1
  # The Account compares a failure with the time it offered this release.
  # Remember its own clock on the most recent successful offer, even if this
  # computer's clock is off. Older curl versions may return just the status.
  if [[ $route == release-feed && $status == '200 '* ]]; then
    offered_at=$(LC_ALL=C jq -ner --arg stamp "${status#* }" '
      $stamp | strptime("%a, %d %b %Y %H:%M:%S GMT") | strftime("%Y-%m-%dT%H:%M:00Z")
    ' 2>/dev/null) || offered_at=''
  fi
  status=${status%% *}
  if $conditional && [[ $status == 304 ]]; then return 3; fi
  [[ $status == "$expected" ]]
}

# managed_release RELEASE RECIPE [PREVIOUS_TAG]: the release a managed Home's Opensteer account names now, and
# nothing else says what such a Home runs: its version and image digests into RELEASE, its
# installer's address and SHA-256 into RECIPE. Fails, naming no release, unless the account answers
# with all of it.
managed_release() {
  local answer status=0
  answer=$(mktemp "$home_dir/feed.XXXXXX") || return
  ask_account release-feed "$answer" "${3:-}" "$1.etag" || status=$?
  if ((status == 0)); then
    follow_account_portal "$answer" || echo "The account's portal could not be written to config.env." >&2
    follow_account_app_host_suffix "$answer" || echo "The account's app host suffix could not be written to config.env." >&2
    jq -ce '.release | select(type == "object") | {version, images}' "$answer" > "$1" 2>/dev/null &&
      jq -ce '.recipe | select(type == "object" and (.url | type) == "string" and
        (.sha256 | type) == "string" and (.sha256 | test("^[0-9a-f]{64}$")))' "$answer" > "$2" 2>/dev/null ||
      status=1
  elif ((status != 3)); then
    echo 'The Opensteer account did not answer.' >&2
  fi
  rm -f -- "$answer"
  return "$status"
}

# set_config_line KEY VALUE: config.env's line for KEY becomes KEY='VALUE', by one rename.
set_config_line() {
  local tmp status=0
  tmp=$(mktemp "$home_dir/config.env.XXXXXX") || return
  # grep finding no other line is fine (1); a failed read or write (2) never replaces config.env.
  grep -v "^$1=" "$home_dir/config.env" > "$tmp" || status=$?
  if ((status > 1)) || ! printf "%s='%s'\n" "$1" "$2" >> "$tmp" ||
    ! publish_file "$tmp" "$home_dir/config.env"; then
    rm -f -- "$tmp"
    return 1
  fi
}

# account_portal ANSWER: the account's portal origin in a boot or release-feed answer, when it is a
# plain HTTPS origin; nothing otherwise.
account_portal() {
  local portal
  portal=$(jq -r '.portalOrigin | select(type == "string")' "$1" 2>/dev/null) || return 0
  # The whole value, one line: an origin and nothing else.
  if [[ $portal =~ ^https://[a-zA-Z0-9.-]+(:[0-9]+)?$ ]]; then printf '%s\n' "$portal"; fi
}

# follow_account_portal ANSWER: config.env names the portal the account's answer gives, so the Host
# links to it from the next start of its containers (a Home made before the boot answer had it
# gets it this way). An answer that names none changes nothing.
follow_account_portal() {
  local portal
  portal=$(account_portal "$1")
  [[ -n $portal ]] || return 0
  grep -qxF "OPENSTEER_HOME_PORTAL_ORIGIN='$portal'" "$home_dir/config.env" && return 0
  set_config_line OPENSTEER_HOME_PORTAL_ORIGIN "$portal" &&
    echo "This Home now links to its Opensteer account's portal: $portal" >&2
}

# remove_config_line KEY: removes KEY=... lines from config.env by one rename.
remove_config_line() {
  local tmp status=0
  tmp=$(mktemp "$home_dir/config.env.XXXXXX") || return
  grep -v "^$1=" "$home_dir/config.env" > "$tmp" || status=$?
  if ((status > 1)) || ! publish_file "$tmp" "$home_dir/config.env"; then
    rm -f -- "$tmp"
    return 1
  fi
}

# account_app_host_suffix ANSWER: the Home's app host suffix in a boot or release-feed answer,
# when it is a valid lowercase DNS name with room for a 26-character app key; nothing otherwise.
account_app_host_suffix() {
  local suffix
  suffix=$(jq -r '.appHostSuffix | select(type == "string")' "$1" 2>/dev/null) || return 0
  if [[ $suffix != *$'\n'* ]] && valid_app_host_suffix "$suffix"; then printf '%s\n' "$suffix"; fi
}

# follow_account_app_host_suffix ANSWER: config.env names the app host suffix the account's
# answer gives, so Host and Caddy start with it together. An explicit null removes it; an absent
# key (older account) or invalid value changes nothing.
follow_account_app_host_suffix() {
  local suffix
  if jq -e 'has("appHostSuffix") and .appHostSuffix == null' "$1" >/dev/null 2>&1; then
    grep -q '^OPENSTEER_HOME_APP_HOST_SUFFIX=' "$home_dir/config.env" || return 0
    remove_config_line OPENSTEER_HOME_APP_HOST_SUFFIX &&
      echo "This Home no longer serves apps under an app host suffix." >&2
    return
  fi
  suffix=$(account_app_host_suffix "$1")
  [[ -n $suffix ]] || return 0
  [[ $(configured_app_host_suffix 2>/dev/null || :) == "$suffix" ]] && return 0
  set_config_line OPENSTEER_HOME_APP_HOST_SUFFIX "$suffix" &&
    echo "This Home now serves apps under: $suffix" >&2
}

# release_change <active selection> <candidate selection>: same (this exact release), rebuild (the
# same version with other images), newer or older.
release_change() {
  local old new
  if cmp -s "$1" "$2"; then echo same; return; fi
  old=$(sed -n 's/^OPENSTEER_HOME_VERSION=//p' "$1")
  new=$(sed -n 's/^OPENSTEER_HOME_VERSION=//p' "$2")
  if [[ $old == "$new" ]]; then echo rebuild
  elif [[ $(printf '%s\n%s\n' "$old" "$new" | sort -V | tail -1) == "$new" ]]; then echo newer
  else echo older; fi
}

fetch_manifest() {
  curl -q --fail --silent --show-error --proto '=https' --tlsv1.2 \
    --connect-timeout 10 --max-time 30 --max-filesize 131072 --output "$2" -- "$1"
}

release_to_env() {
  local manifest=$1 destination=$2 pinned=${3:-false} service ref version tmp
  version=$(jq -er '.version | select(type == "string" and test("^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\z") and length <= 79 and . != "0.0.0")' "$manifest") ||
      fail "Invalid Home release version."
  if "$pinned"; then
    jq -e '.images | keys == ["browser-egress","browser-runtime","channel-runtime","gateway","host","runner"]' "$manifest" >/dev/null ||
      fail 'Managed Home releases require exactly six images.'
  fi
  tmp=$(mktemp "${destination}.XXXXXX") || fail 'The release selector could not be written.'
  printf 'OPENSTEER_HOME_VERSION=%s\n' "$version" > "$tmp" || fail 'The release selector could not be written.'
  for service in "${services[@]}"; do
    if ! ref=$(jq -er --arg service "$service" --arg version "$version" --argjson pinned "$pinned" '
      (if $pinned then .images[$service]
       else .images[$service] // ("ghcr.io/steerlabs/opensteer-home-" + $service + ":" + $version)
       end) |
      select(type == "string" and length <= 512 and
        (if $pinned then test("^[a-z0-9./_:-]+@sha256:[0-9a-f]{64}\\z")
         else test("^[a-z0-9][a-z0-9./:_-]*[a-z0-9_.-](@sha256:[a-f0-9]{64})?\\z"; "i") end))
    ' "$manifest"); then
      rm -f -- "$tmp"
      if "$pinned"; then fail "Managed Home releases require a digest for $service."; fi
      fail "Invalid image reference for $service."
    fi
    printf 'OPENSTEER_HOME_%s_IMAGE=%s\n' "$(printf %s "$service" | tr 'a-z-' 'A-Z_')" "$ref" >> "$tmp" ||
      fail 'The release selector could not be written.'
  done
  publish_file "$tmp" "$destination" || { rm -f -- "$tmp"; fail 'The release selector could not be written.'; }
}

compose_project() { compose config --format json | jq -er '.name'; }

check_release_stamps() {
  local selector=$1 version service image actual config
  version=$(sed -n 's/^OPENSTEER_HOME_VERSION=//p' "$selector") || return
  config=$(release_env="$selector" compose config --format json) || return
  # Only the images this Home runs: a Cloud Computer never runs the two browser ones.
  for service in $(running_services); do
    image=$(jq -er --arg service "$service" '.services[$service].image' <<< "$config") || return
    actual=$(docker run --rm "${docker_log_options[@]}" --network none --user 0:0 \
      --entrypoint cat "$image" /usr/local/share/opensteer/release.json |
      jq -er '.version') || fail "Could not read the $service release stamp."
    if [[ $actual != "$version" ]]; then
      # A successful read of another version is a release fault. A failed
      # read, including an image that could not run here, proves nothing.
      echo "The $service image does not match release $version." >&2
      exit 78
    fi
  done
}

install_sandbox_policies() {
  local destination=${1:-$release_dir} service policy image tmp enabled
  # Read the complete list once. Under pipefail, grep -q can close the
  # pipe after a match and turn the producer’s SIGPIPE into a false miss.
  enabled=$(running_services) || return
  for service in browser-runtime runner; do
    # No Browser Runtime runs on a Cloud Computer: Compose needs no policy for a service it
    # never creates, and its image is never pulled there.
    if ! grep -Fqx -- "$service" <<< "$enabled"; then continue; fi
    case "$service" in
      browser-runtime) policy=chromium-oci.json ;;
      runner) policy=runner-oci.json ;;
    esac
    image=$(compose config --format json | jq -er --arg service "$service" '.services[$service].image') || return
    tmp=$(mktemp "$destination/$policy.XXXXXX") || return
    docker run --rm "${docker_log_options[@]}" --network none \
      --entrypoint cat "$image" "/usr/local/share/opensteer/$policy" > "$tmp" &&
      mv -f -- "$tmp" "$destination/$policy" || { rm -f -- "$tmp"; return 1; }
  done
}

runner_apparmor_rules() {
  printf 'abi <abi/4.0>,\nprofile %s flags=(unconfined) {\n  userns,\n}\n' "$1"
}

prepare_runner_apparmor() {
  local profile name
  name=$(compose_project) || return
  profile="${name}-runner-userns"
  if docker info --format '{{json .SecurityOptions}}' | jq -e 'any(.[]; startswith("name=apparmor"))' >/dev/null; then
    command -v apparmor_parser >/dev/null || fail "Install the apparmor package for the Home Runner profile."
    runner_apparmor_rules "$profile" | apparmor_parser -r -K || return
    printf '%s\n' "$profile" > "$home_dir/runner-apparmor.name"
  else
    rm -f -- "$home_dir/runner-apparmor.name"
  fi
}

# Unloads the Runner profile this Home loaded; one that is no longer loaded (after a reboot,
# say) is already gone.
remove_runner_apparmor() {
  local profile
  if [[ -s "$home_dir/runner-apparmor.name" ]]; then
    profile=$(cat "$home_dir/runner-apparmor.name")
    if [[ -r /sys/kernel/security/apparmor/profiles ]] &&
      grep -q "^$profile (" /sys/kernel/security/apparmor/profiles; then
      runner_apparmor_rules "$profile" | apparmor_parser -R
    fi
    rm -f -- "$home_dir/runner-apparmor.name"
  fi
}

host_pid() {
  local owner
  owner=$(compose ps -q host) && [[ -n $owner ]] && docker inspect --format '{{.State.Pid}}' "$owner"
}

# This Home's own Compose project, as compose() names it outside a staged restore: the name it
# passes, or compose.yaml's own (compose_project asks Compose itself, at a Compose CLI's cost).
pod_project() {
  local project
  project=$(sed -n "s/^COMPOSE_PROJECT_NAME='\([^']*\)'$/\1/p" "$home_dir/config.env") || return
  printf '%s\n' "${project:-opensteer-home}"
}

# The pod as Docker has it: one line per container of this Home's project (no one-off runs) with
# its service, state, health (none without a check) and PID. Two docker calls in place of a
# Compose CLI each for the Host's PID, the health check and the machine status: each of those
# parses every recipe file, most of a maintenance pass's CPU.
pod_snapshot() {
  local project ids
  project=$(pod_project) || return
  ids=$(docker ps -aq --filter "label=com.docker.compose.project=$project" \
    --filter label=com.docker.compose.oneoff=False) || return
  [[ -n $ids ]] || return 0
  # shellcheck disable=SC2086 # One container ID per word.
  docker inspect --format '{{index .Config.Labels "com.docker.compose.service"}} {{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} {{.State.Pid}}' $ids
}

# snapshot_host_pid SNAPSHOT: the Host's PID while it runs; fails when it does not.
snapshot_host_pid() {
  local service state health pid
  while read -r service state health pid; do
    if [[ $service == host && $state == running && $pid =~ ^[1-9][0-9]*$ ]]; then
      printf '%s\n' "$pid"
      return 0
    fi
  done <<< "$1"
  return 1
}

# pod_healthy SNAPSHOT: as many containers of the Home's services as run here, all healthy.
pod_healthy() {
  local service state health pid count=0 expected
  expected=$(($(running_services | wc -l) + 1))
  while read -r service state health pid; do
    [[ " postgres ${services[*]} " == *" $service "* ]] || continue
    [[ $health == healthy ]] || return 1
    count=$((count + 1))
  done <<< "$1"
  ((count == expected))
}

firewall() {
  local pid=$1 action=$2 ipv6=false
  if [[ -f "$home_dir/ipv6.enabled" ]]; then ipv6=true; fi
  "$release_dir/firewall.sh" "$pid" "$action" "$ipv6"
}

apply_firewall() { firewall "$1" apply; }

check_firewall() { firewall "$1" check; }

# Whether a saved boot answer may be used again: a JSON object holding what install.sh reads
# from it next (the release and the credentials). A file that does not parse is not usable.
usable_boot_answer() {
  jq -e 'def text: type == "string" and length > 0;
    select(type == "object" and (.release | type) == "object" and (.setupCodeDigest | text) and
      (has("restoreSnapshot") | not) and
      (if .storage == "disk-snapshots" then
        (.managedHome != null and
          (has("backup") or has("egress") | not))
       else
        (has("storage") | not) and
        all(.backup.repository, .backup.password, .backup.accessKeyId, .backup.secretAccessKey; text)
       end) and
      (.managedHome == null or ((.accountOrigin | text) and (.managedHome.cloudComputerId | text) and
        (.managedHome.generation | type) == "number" and
        (.managedHome.oidc.clientId | text) and (.managedHome.oidc.clientSecret | text)))) |
    true' "$1" >/dev/null 2>&1
}

# host_container: the id of the Host's container, while one exists; fails when none does.
host_container() {
  local project id
  project=$(pod_project) || return
  id=$(docker ps -aq --no-trunc --filter "label=com.docker.compose.project=$project" \
    --filter label=com.docker.compose.service=host --filter label=com.docker.compose.oneoff=False) || return
  [[ -n $id && $id != *$'\n'* ]] || return 1
  printf '%s\n' "$id"
}

# stranded_services HOST: the services whose containers join the network namespace of a container
# other than HOST (`network_mode: service:host`, as Docker holds it), one per line. A Host created
# anew leaves every container that joined the old one where nothing listens any more.
stranded_services() {
  local project ids
  project=$(pod_project) || return
  ids=$(docker ps -aq --filter "label=com.docker.compose.project=$project" \
    --filter label=com.docker.compose.oneoff=False) || return
  [[ -n $ids ]] || return 0
  # shellcheck disable=SC2086 # One container ID per word.
  docker inspect --format '{{index .Config.Labels "com.docker.compose.service"}} {{.HostConfig.NetworkMode}}' $ids |
    awk -v host="container:$1" '$2 ~ /^container:/ && $2 != host { print $1 }' | sort -u
}

# await_pod: the whole pod healthy within 240 s; fails as soon as a container of it stops. Compose's own
# --wait goes on waiting for the services beside a Host that died meanwhile.
await_pod() {
  local end=$((SECONDS + 240)) snapshot
  while ((SECONDS < end)); do
    snapshot=$(pod_snapshot) || return
    pod_healthy "$snapshot" && return 0
    [[ $snapshot != *" exited "* && $snapshot != *" dead "* ]] || return 1
    sleep 1
  done
  return 1
}

# start_pod: PostgreSQL and the Host, the Host's firewall, then every other service. When the Host
# was created anew (its configuration, limits or image changed, or none ran), each service that
# joins its network namespace and still joins the old one is created anew in the same start, after
# the firewall. A Cloud Computer switching releases also takes new gateway and messaging
# images when its Host stays up.
start_pod() {
  local pid namespace host stranded line joined=()
  local wait=(--wait --wait-timeout 240) others=(--no-recreate --pull never)
  # During a Cloud Computer switch only the gateway, messaging and a browser of its own join the
  # Host. They can start after the firewall while the Host loads. await_pod checks them all
  # together. Keep the startup order for local Runners and first installs.
  if [[ -n ${OPENSTEER_HOME_SWITCHING:-} && -f $home_dir/personal-linux ]]; then
    wait=()
    # The Host can stay up when only a service beside it changed.
    others=(--no-deps --pull never gateway channel-runtime)
    if runs_own_browser; then others+=(browser-egress browser-runtime); fi
  fi
  write_caddyfile || return
  prepare_runner_apparmor || return
  if compose up -d "${wait[@]}" --pull never postgres host &&
    pid=$(host_pid) && namespace=$(readlink "/proc/$pid/ns/net") &&
    apply_firewall "$pid" && check_firewall "$pid" &&
    [[ $(host_pid) == "$pid" && $(readlink "/proc/$pid/ns/net") == "$namespace" ]] &&
    host=$(host_container) && stranded=$(stranded_services "$host") &&
    { [[ -z $stranded ]] || {
      while IFS= read -r line; do joined+=("$line"); done <<< "$stranded" &&
      compose up -d --force-recreate --no-deps --pull never "${joined[@]}"; }; } &&
    compose up -d "${others[@]}" && await_pod &&
    [[ $(host_pid) == "$pid" && $(readlink "/proc/$pid/ns/net") == "$namespace" ]] &&
    check_firewall "$pid" && printf '%s\n' "$pid" > "$home_dir/host.pid"; then
    return 0
  fi
  compose logs --no-color --tail 20 >&2 || true
  # A migrated release has already committed. Inspect it before Compose removes
  # the evidence. Its caller must never restore a dump over a possible write.
  if [[ ${1:-} == own && -f "$home_dir/managed" ]] && candidate_host_failed && update_machine_healthy; then
    compose down || return 1
    return 6
  fi
  # A failed gate inspects the candidate first. stop_switch then stops the
  # whole project under the same lock, also on recovery after a power cut.
  [[ ${1:-} == gate ]] || compose down
  return 1
}

# mend_pod SNAPSHOT HOST_WELL: starts again what died and what stands on it, and leaves the rest running.
# PostgreSQL outlives its Host. What stopped is started again, not made anew, so its log stays. The
# services that join the Host's network namespace go with a Host that stopped (its namespace is
# gone) and are made anew after it. When the mending fails, the whole Home starts from nothing.
mend_pod() {
  local service state health database=true host=$2 wanted broken=()
  wanted=" $(running_services | tr '\n' ' ')"
  while read -r service state health _; do
    [[ $state != running || $health != healthy || "$wanted postgres " != *" $service "* ]] || continue
    case $service in postgres) database=false ;; host) host=false ;; ?*) broken+=("$service") ;; esac
  done <<< "$1"
  $database || host=false
  if ! $host; then
    broken=()
    while IFS= read -r service; do broken+=("$service"); done < <(running_services | grep -vx host)
  fi
  if ! { { ((${#broken[@]} == 0)) || compose rm --stop --force "${broken[@]}"; } &&
    { $host || compose stop host; } && { $database || compose stop postgres; }; }; then
    compose down
  fi
  start_pod
}

local_discovery() {
  compose exec -T host node -e '
    const {createHash,createPublicKey}=require("node:crypto");
    const origin=new URL(process.env.OPENSTEER_CANONICAL_ORIGIN);
    (async () => {
      const response=await fetch("http://127.0.0.1:4310/.well-known/opensteer",{
        headers:{host:origin.host,"x-forwarded-proto":"https"}, signal:AbortSignal.timeout(5000)
      });
      if (!response.ok) throw Error("Discovery returned HTTP "+response.status);
      const {authority:{document,publicKey}}=await response.json();
      const localKey=createPublicKey(require("node:fs").readFileSync(process.env.OPENSTEER_HOST_PUBLIC_KEY_PATH));
      const spki=localKey.export({format:"der",type:"spki"});
      if (!spki.equals(Buffer.from(publicKey.spki,"base64url"))) throw Error("Discovery key differs from local Host key");
      console.log(JSON.stringify({deploymentId:document.deploymentId,hostKeyFingerprint:"sha256:"+createHash("sha256").update(spki).digest("base64url")}));
    })().catch(e=>{console.error(e.message);process.exitCode=1});
  '
}

# host_healthz [PID]: reads GET /healthz from the running Host over loopback without starting Node.
# With the Host's PID it is asked in that process's network namespace, at a fraction of what Docker
# spends to start a process in the container: a maintenance pass knows the PID and asks every 15 s.
# A Host that takes the connection and never answers has not answered: the pass goes on to mend it.
host_healthz() {
  local probe='exec 3<>/dev/tcp/127.0.0.1/4310 && printf "GET /healthz HTTP/1.0\r\nHost: 127.0.0.1:4310\r\nConnection: close\r\n\r\n" >&3 && cat <&3'
  local container='' raw status
  if [[ -n ${1:-} ]]; then
    raw=$(timeout 10 nsenter -t "$1" -n bash -c "$probe") || return 1
  elif container=$(host_container 2>/dev/null) && [[ -n $container ]]; then
    raw=$(timeout 10 docker exec "$container" bash -c "$probe") || return 1
  else
    raw=$(compose exec -T host bash -c "$probe") || return 1
  fi
  status=$(head -n 1 <<< "$raw" | tr -d '\r')
  [[ $status == "HTTP/1.0 200 "* || $status == "HTTP/1.1 200 "* ]] || return 1
  awk 'BEGIN{body=0} body{print} /^\r?$/{body=1}' <<< "$raw"
}

# host_is_superseded [PID]: whether the running Host says that Opensteer moved to another computer.
host_is_superseded() {
  local health
  health=$(host_healthz "$@" 2>/dev/null) || return 1
  jq -e '.ok == true and .superseded == true' <<< "$health" >/dev/null 2>&1
}

claimed_state() {
  local config
  config=$(compose exec -T host node -e '
    const origin=process.env.OPENSTEER_CANONICAL_ORIGIN;
    const local="http://127.0.0.1:4310";
    (async () => {
      const headers={host:new URL(origin).host,origin,"x-forwarded-proto":"https"};
      const discovery=await fetch(local+"/.well-known/opensteer",{headers});
      const {apiVersion}=await discovery.json();
      const response=await fetch(local+"/v1/rpc/auth.config?input=%7B%7D",{
        headers:{...headers,"x-opensteer-api-version":String(apiVersion)}
      });
      if (!response.ok) throw new Error("Host RPC returned HTTP "+response.status);
      console.log(JSON.stringify(await response.json()));
    })().catch(e=>{console.error(e.message);process.exitCode=1});
  ') || return
  jq -er '.data.setupState | select(. == "complete" or . == "required")' <<< "$config"
}

# Fetches a release's images: pulled, or with LOCAL true the six Home images already on this
# machine (deploy/home/build-images.sh builds them), their release stamps checked; PostgreSQL
# is still pulled.
fetch_release_images() {
  local selector=$1 local=$2 config service image missing=()
  if [[ $local != true ]]; then
    if [[ -f "$home_dir/managed" ]]; then
      # A Cloud Computer never runs the two browser images: they are not pulled.
      # shellcheck disable=SC2046 # one service per word.
      release_env="$selector" compose pull --quiet postgres $(running_services)
    else
      release_env="$selector" compose pull --quiet
    fi
    return
  fi
  release_env="$selector" compose pull --quiet postgres || return
  config=$(release_env="$selector" compose config --format json) || return
  for service in $(running_services); do
    image=$(jq -er --arg service "$service" '.services[$service].image' <<< "$config") || return
    docker image inspect "$image" >/dev/null 2>&1 || missing+=("$image")
  done
  ((${#missing[@]} == 0)) ||
    fail "These Home images are not on this machine: ${missing[*]}. Build them with: sudo bash deploy/home/build-images.sh MANIFEST.json"
  check_release_stamps "$selector"
}

# Whether an installed Home was ever claimed: its running Host says so, and a Home whose
# database was never created was never claimed. Anything else needs the Home started.
installed_claim_state() {
  local volume
  if [[ -n $(compose ps -q host 2>/dev/null) ]]; then
    claimed_state
    return
  fi
  volume=$(compose config --format json | jq -er '.volumes["postgres-data"].name') || return
  if docker volume inspect "$volume" >/dev/null 2>&1; then return 1; fi
  echo required
}

# Stops the Home's containers even when its release selector is gone.
compose_down_home() {
  local selector="$release_dir/images.env" placeholder='' service status=0
  if [[ ! -f $selector ]]; then
    placeholder=$(mktemp "$home_dir/images.placeholder.XXXXXX")
    {
      echo 'OPENSTEER_HOME_VERSION=0.0.1'
      for service in "${services[@]}"; do
        printf 'OPENSTEER_HOME_%s_IMAGE=placeholder\n' "$(printf %s "$service" | tr 'a-z-' 'A-Z_')"
      done
    } > "$placeholder"
    selector=$placeholder
  fi
  release_env="$selector" compose down "$@" || status=$?
  if [[ -n $placeholder ]]; then rm -f -- "$placeholder"; fi
  return "$status"
}

# Everything an install, its operations and its interrupted ones leave in the Home directory.
remove_home_files() {
  rm -f -- "$home_dir/"{update.trial.new,update.trial.wait,update.trial.wait.new,update.trial.stop,update.trial.stop.new}
  rm -rf -- "${home_dir:?}/"{secrets,boot,identity,releases,restore.pending,restore.pending.retired}
  rm -rf -- "$home_dir/"{install,backup,egress,images.placeholder,feed,config.env,Caddyfile}.??????
  rm -f -- "$home_dir/"{current,current.new,previous,previous.new,update.pending,update.pending.new,update.waiting,update.failed,update.failed.new,units.enabled,database.size,config.env,volumes.env,tls.caddy,Caddyfile,setup-link.pending,operation.lock,host.pid,managed,superseded,personal-linux,own-browser,ipv6.enabled,backup-ca.pem,local-images,backup.resume,runner-apparmor.name,unit-prefix}
}

# Whether this Home was installed with --local-images.
uses_local_images() {
  if [[ -f "$home_dir/local-images" ]]; then echo true; else echo false; fi
}

# The units this Home was installed under, as its install recorded them.
installed_unit_prefix() {
  local unit=opensteer-home
  if [[ -s "$home_dir/unit-prefix" ]]; then unit=$(cat "$home_dir/unit-prefix"); fi
  printf '%s\n' "$unit"
}

# Only the Home in the default directory, with the default units, owns the command on the path.
owns_operator_command() {
  [[ $home_dir == "$default_home_dir" && ${OPENSTEER_HOME_UNIT_PREFIX:-opensteer-home} == opensteer-home ]]
}

# fetch_recipe URL SHA256 DIRECTORY PINNED: a release from its standalone installer, checked against
# its SHA-256 and unpacked into the new, empty DIRECTORY without running anything of it: exactly
# the files its own list names and its version, each a regular file. PINNED (a managed Home)
# fetches only from public addresses.
fetch_recipe() {
  local url=$1 sha=$2 directory=$3 pinned=$4 bundle="$3/.bundle" archive="$3/.bundle.tgz" name list args=() hop
  [[ ${#url} -le 2048 && $url =~ ^https://[^@/?#[:space:]]+(/[^?#[:space:]]*)?$ && $sha =~ ^[0-9a-f]{64}$ ]] ||
    { echo 'The release names an invalid recipe.' >&2; return 1; }
  # GitHub answers for a release's file with the address where it lies for some minutes. Followed
  # once, and by hand, so that a managed Home checks that address like the first.
  for hop in first second; do
    if $pinned; then
      name=$(public_address_resolution "${url%%\?*}") || { echo 'The recipe must resolve only to public HTTPS addresses.' >&2; return 1; }
      args=(--noproxy '*' --resolve "$name")
    fi
    url=$(curl -q --fail --silent --show-error --proto '=https' --tlsv1.2 --max-time 120 \
      --max-filesize 16777216 "${args[@]}" --output "$bundle" --write-out '%{redirect_url}' --globoff -- "$url") ||
      { echo 'The recipe could not be downloaded.' >&2; return 1; }
    [[ -n $url ]] || break
    [[ $hop == first && ${#url} -le 4096 && $url =~ ^https://[^@/?#[:space:]]+/[^#[:space:]]*$ ]] ||
      { echo 'The recipe leads somewhere else.' >&2; return 1; }
  done
  [[ $(openssl dgst -sha256 -r "$bundle" | cut -d' ' -f1) == "$sha" ]] ||
    { echo 'The recipe does not match its SHA-256.' >&2; return 1; }
  sed -n "/^base64 -d <<'OPENSTEER_HOME_FILES'/,/^OPENSTEER_HOME_FILES\$/p" "$bundle" | sed '1d;$d' |
    base64 -d > "$archive" 2>/dev/null && list=$(tar -tzf "$archive") || { echo 'The recipe is not an installer.' >&2; return 1; }
  while IFS= read -r name; do
    name=${name#./}
    [[ -z $name || $name =~ ^[a-z0-9][a-z0-9._-]*$ ]] || { echo 'The recipe holds an unexpected path.' >&2; return 1; }
  done <<< "$list"
  tar -xzf "$archive" -C "$directory" && rm -f -- "$bundle" "$archive" || return 1
  list=" $(sed -n 's/^release_files=(\(.*\))$/\1/p' "$directory/common.sh" 2>/dev/null) version "
  for name in $list; do
    [[ -f "$directory/$name" && ! -L "$directory/$name" ]] || { echo "The recipe lacks $name." >&2; return 1; }
  done
  # Nothing else: the Home writes the rest of a release (its selector, policies and dump) itself.
  for name in "$directory"/*; do
    [[ $list == *" ${name##*/} "* ]] || { echo "The recipe holds ${name##*/}, which it does not list." >&2; return 1; }
  done
}

# The release the Home runs: the directory `current` names.
current_release() {
  local target
  target=$(readlink -- "$home_dir/current") && [[ $target =~ ^releases/[a-zA-Z0-9._-]+$ && -d "$home_dir/$target" ]] ||
    { echo 'This Home has no current release.' >&2; return 1; }
  printf '%s\n' "$home_dir/$target"
}

# switch_link TARGET LINK: LINK names TARGET from one rename on, never a moment without it.
switch_link() {
  local keep=-T
  if [[ $(uname -s) == Darwin ]]; then keep=-h; fi # macOS, where only the tests run
  ln -sfn -- "$1" "$2.new" && mv -f "$keep" -- "$2.new" "$2" && sync "${2%/*}"
}

# new_release NAME: a new, empty release directory beside the others.
new_release() { install -d -m 0700 "$home_dir/releases" && mktemp -d "$home_dir/releases/${1:-release}-XXXXXX"; }

# install_release SOURCE: a new release holding the release files (and version) of SOURCE, an
# unpacked installer or this checkout.
install_release() {
  local release name
  release=$(new_release "$(cat "$1/version" 2>/dev/null)") || return
  for name in "${release_files[@]}"; do install -m 0700 "$1/$name" "$release/$name" || return; done
  if [[ -f "$1/version" ]]; then install -m 0600 "$1/version" "$release/version" || return; fi
  printf '%s\n' "$release"
}

# images_present: every image this Home runs of this release, PostgreSQL's too, is on this machine.
images_present() {
  local images service image
  images=$(service_images) || return
  while read -r service image; do
    docker image inspect "$image" >/dev/null 2>&1 || { echo "The image $image is not on this machine." >&2; return 1; }
  done <<< "$images"
}

# service_images: "SERVICE IMAGE" for PostgreSQL and each service this Home runs, from one reading
# of this release's Compose configuration; fails when one of them names no image.
service_images() {
  local config wanted listed service image
  config=$(compose config --format json) || return
  wanted=" postgres $(running_services | tr '\n' ' ')"
  listed=$(jq -r '.services | to_entries[] | select(.value.image | type == "string") | "\(.key) \(.value.image)"' <<< "$config") ||
    return
  while read -r service image; do
    [[ $wanted == *" $service "* ]] || continue
    printf '%s %s\n' "$service" "$image"
    wanted=${wanted/" $service "/ }
  done <<< "$listed"
  [[ -z ${wanted// /} ]] || { echo "This release names no image for:$wanted" >&2; return 1; }
}

# release_named RELEASE: its images as its manifest names them (release.env, what "the same
# release" compares); images.env holds what they resolved to on this machine.
release_named() {
  if [[ -f $1/release.env ]]; then printf '%s\n' "$1/release.env"; else printf '%s\n' "$1/images.env"; fi
}

# pin_release: this release's images as their own identities on this machine: images.ids lists the
# id of every image it runs (PostgreSQL's too), and images.env names each selected image by its
# digest or by a tag of the Home's own made from its id, so a tag moved later never changes what
# this release starts. Cleanup compares those ids.
pin_release() {
  local images_of service image id key line tag pins=() images="$release_dir/images.env" inventory="$release_dir/images.ids" acquired
  [[ -f "$release_dir/release.env" ]] || cp -p -- "$images" "$release_dir/release.env" || return
  images_of=$(service_images) || return
  acquired=$(cut -d' ' -f2 "$inventory" 2>/dev/null || :)
  while read -r service image; do
    id=$(docker image inspect --format '{{.Id}}' "$image") && [[ $id =~ ^sha256:[0-9a-f]{64}$ ]] ||
      { echo "The image $image is not on this machine." >&2; return 1; }
    printf '%s %s\n' "$id" "$image" >> "$inventory.used" || return
    if grep -qxF -- "$image" <<< "$acquired"; then printf '%s %s\n' "$id" "$image" >> "$inventory" || return; fi
    [[ $service == postgres || $image =~ @sha256:[0-9a-f]{64}$ ]] && continue
    # Recorded before it is made, so whatever stops this leaves nothing the cleanup cannot name.
    tag="opensteer-home-image/$service:${id#sha256:}"
    printf '%s %s\n' "$id" "$tag" >> "$inventory" && docker image tag "$id" "$tag" || return
    key="OPENSTEER_HOME_$(printf %s "$service" | tr 'a-z-' 'A-Z_')_IMAGE"
    pins+=("$key=$tag")
  done <<< "$images_of"
  while IFS= read -r line; do
    for key in "${pins[@]}"; do [[ ${key%%=*} != "${line%%=*}" ]] || line=$key; done
    printf '%s\n' "$line"
  done < "$images" > "$images.new" || return
  publish_file "$images.new" "$images" && sync -- "$inventory" && mv -f -- "$inventory.used" "$release_dir/images.used"
}

# plan_inventory LOCAL: before a release's images are fetched, the names this Home is about to pull
# for it (PostgreSQL's; and, unless LOCAL is true, the selected ones), so the cleanup can name
# whatever a stopped fetch left. Only what the Home pulled or made is ever removed.
plan_inventory() {
  local images_of service image
  images_of=$(service_images) || return
  while read -r service image; do
    [[ $service == postgres || $1 != true ]] || continue
    printf -- '- %s\n' "$image" >> "$release_dir/images.ids" || return
  done <<< "$images_of"
  sync -- "$release_dir/images.ids"
}

# MiB for compressed and unpacked images when no layers are shared. On 29 December 2026
# a Cloud Computer with its own browser used 5304 MiB, including 3727 for Browser Runtime.
release_image_mib() {
  if runs_own_browser; then echo 6000
  elif [[ -f "$home_dir/managed" ]]; then echo 4600
  else echo 9900
  fi
}

room_on_docker_disk() {
  local need=$1 root free
  root=$(docker info --format '{{.DockerRootDir}}') && [[ $root == /* ]] &&
    free=$(df -Pm -- "$root" | awk 'NR == 2 { print $4 }') && [[ $free =~ ^[0-9]+$ ]] ||
    { echo "Docker's free disk could not be read." >&2; return 1; }
  ((free >= need)) || { echo "Docker's disk has $free MiB free. This step needs $need MiB." >&2; return 1; }
}

# room_for_release [images]: room for one more release before anything of it is fetched: its images
# where Docker keeps them (with `images`), and the database's dump beside the Home.
room_for_release() {
  local database space used free state need=256
  if [[ ${1:-} == images ]]; then
    room_on_docker_disk "$(release_image_mib)" || return 1
  fi
  # The database's size, measured while it runs and kept for when it does not.
  state=$(pod_state) || return
  if [[ $state == running ]]; then
    database=$(postgres_tool psql -tAc 'select pg_database_size(current_database())') && [[ $database =~ ^[0-9]+$ ]] &&
      printf '%s\n' "$database" > "$home_dir/database.size" || { echo "The database's size could not be read." >&2; return 1; }
  fi
  database=$(cat "$home_dir/database.size" 2>/dev/null) && [[ $database =~ ^[0-9]+$ ]] || database=0
  need=$((need + database / 1048576))
  space=$(df -Pm -- "$home_dir" | awk 'NR == 2 { print $3, $4 }') && read -r used free <<< "$space" &&
    [[ $used =~ ^[0-9]+$ && $free =~ ^[0-9]+$ ]] ||
    { echo "The Home's free disk could not be read." >&2; return 1; }
  ((free >= need)) && return 0
  echo "The Home's disk has $free MiB free; its database dump takes about $need." >&2
  if [[ -f "$home_dir/managed" && $state == running ]]; then
    request_update_space "$((used + need))"
  fi
  return 1
}

# A Cloud Computer can run out of room for an update before its disk is 70% full.
# Tell the disk service the expected total, preserving any larger request. The next
# scheduled update checks actual free space again, even if the disk could not grow.
request_update_space() {
  # shellcheck disable=SC2016
  compose exec -T host sh -ec '
    file=${OPENSTEER_HOST_DATA_DIR:-/var/lib/opensteer}/disk-expected-mib
    if [ -f "$file" ] && [ ! -L "$file" ] && [ "$(head -c 9 "$file")" -ge "$1" ]; then exit 0; fi
    tmp=$(mktemp "$file.XXXXXX")
    printf "%s\n" "$1" > "$tmp" && mv -f -- "$tmp" "$file"
  ' home-disk "$1" || echo "Could not request more disk space." >&2
}

# pod_state: running or down (whether the Home's database runs, which a dump needs); a failed
# query of Docker is neither, and fails.
pod_state() {
  local snapshot
  snapshot=$(pod_snapshot) || { echo "Docker could not say whether this Home runs." >&2; return 1; }
  if awk '$1 == "postgres" && $2 == "running" { found = 1 } END { exit !found }' <<< "$snapshot"; then
    echo running
  else
    echo down
  fi
}

# run_release RELEASE STEP [ARG]: RELEASE's own code runs a step of a switch to it, in its own
# process under its caller's lock (the step takes no lock).
run_release() { OPENSTEER_HOME_SWITCHING=${1##*/} "$1/opensteer-home" "${@:2}"; }

# own_home STATE: after a switch, or one undone, the current release's own code owns the Home
# (release-own), never the functions of the code that switched: those compute their own release's
# limits, which another release's Compose files would then run with.
own_home() {
  local current
  current=$(current_release) && run_release "$current" release-own "$1"
}

# own_release STATE (release-own): this release runs as the main unit had the Home: running while
# the unit is active (a pod its gate already started as asked is left as it is: Compose changes
# nothing); stopped when a person stopped it; started through the unit when its last start had
# failed, so that systemd owns what runs.
own_release() {
  case $1 in
    inactive) compose down ;;
    failed) systemctl start --no-block "$(installed_unit_prefix).service" ;;
    *) start_pod own ;;
  esac
}

# prepare_release (release-prepare): this release readied while another runs: every image its own
# Compose files name obtained and here, its sandbox policies read from them, its units checked.
prepare_release() {
  local answer staged=false
  [[ $(compose_project) == "$(pod_project)" ]] || fail "The release's Compose project is not this Home's."
  # An older updater may have allowed too little for this recipe. A recipe-only
  # update or a second, stopped attempt can already have every image here.
  if images_present 2>/dev/null; then staged=true; fi
  if [[ -f "$home_dir/managed" ]]; then
    # shellcheck source=deploy/home/update-trial.sh
    source "$release_dir/update-trial.sh"
    prepare_migration before-pull "$staged" || return
  fi
  # A managed Home follows what its account gives now, which this release's containers read when
  # its gate starts them (a Home whose running code predates that learns it here).
  if [[ -f "$home_dir/managed" ]] && answer=$(mktemp "$home_dir/feed.XXXXXX"); then
    if ask_account release-feed "$answer"; then
      follow_account_portal "$answer" || :
      follow_account_app_host_suffix "$answer" || :
    fi
    rm -f -- "$answer"
  fi
  # Its Host does not start without one. Said here, the Home goes on with the release it has.
  if grep -q "^OPENSTEER_HOME_MANAGED_ID='." "$home_dir/config.env" &&
    ! grep -q "^OPENSTEER_HOME_PORTAL_ORIGIN='https://" "$home_dir/config.env"; then
    fail "The Opensteer account's portal is not known here yet."
  fi
  if ! $staged; then room_on_docker_disk "$(release_image_mib)" || return 1; fi
  plan_inventory "$(uses_local_images)" || fail "The release's images could not be recorded."
  fetch_release_images "$release_dir/images.env" "$(uses_local_images)" || fail "The release's images could not be obtained."
  if [[ -f "$home_dir/managed" ]]; then
    check_release_stamps "$release_dir/images.env" || fail "The release's images are not this release."
  fi
  pin_release || fail "The release's images are not all on this machine."
  install_sandbox_policies || fail "The release's sandbox policies could not be read."
  check_units || fail "The release's units are incomplete."
  if [[ -f "$home_dir/managed" ]]; then prepare_migration || return; fi
  # Older updaters can stop the Home without another check of Docker's disk.
  room_on_docker_disk 512
}

trial_release() {
  # shellcheck source=deploy/home/update-trial.sh
  source "$release_dir/update-trial.sh"
  try_migration stopped
}

# check_units: the units this release writes, in staging: the main service and each scheduled task's
# service and timer, each running the Home's current command.
check_units() {
  local units="$release_dir/units.check" unit command="$home_dir/current/opensteer-home"
  unit=$(installed_unit_prefix)
  rm -rf -- "$units" && mkdir -- "$units" &&
    OPENSTEER_HOME_UNITS_CHECK="$units" "$release_dir/install-scheduler.sh" "$home_dir" "$unit" || return
  grep -qxF "ExecStart=$command start" "$units/$unit.service" && grep -qxF "ExecStop=$command stop" "$units/$unit.service" &&
    grep -qxF "ExecStart=$command scheduled-update" "$units/$unit-update.service" &&
    grep -qxF "ExecStart=$command maintain" "$units/$unit-maintain.service" &&
    grep -qxE 'OnCalendar=.+' "$units/$unit-update.timer" &&
    grep -qxE 'OnUnitInactiveSec=.+' "$units/$unit-maintain.timer" || return
  if [[ ! -f "$home_dir/managed" ]]; then
    grep -qxF "ExecStart=$command scheduled-backup" "$units/$unit-backup.service" &&
      grep -qxE 'OnCalendar=.+' "$units/$unit-backup.timer" || return
  fi
  # Each schedule as systemd itself reads it, where it is there to ask.
  if command -v systemd-analyze >/dev/null; then
    while IFS='=' read -r key value; do
      case $key in
        OnCalendar) systemd-analyze calendar -- "$value" >/dev/null 2>&1 || return ;;
        OnBootSec | OnUnitInactiveSec | AccuracySec | RandomizedDelaySec)
          systemd-analyze timespan -- "$value" >/dev/null 2>&1 || return ;;
      esac
    done < <(cat "$units/$unit"-*.timer)
  fi
  rm -rf -- "$units"
}

# A live dump is safe to keep only when no migration will run. Read the exact list from the
# pinned candidate without mounting any of the Home. Any doubt costs a stopped dump instead.
same_migrations() {
  local image wanted applied
  image=$(sed -n 's/^OPENSTEER_HOME_HOST_IMAGE=//p' "$1/images.env") && [[ -n $image ]] &&
    wanted=$(docker run --rm "${docker_log_options[@]}" --pull never --network none \
      --read-only --cap-drop ALL --security-opt no-new-privileges \
      --entrypoint node "$image" dist/deployment-transfer.js migration-names) && [[ -n $wanted ]] &&
    applied=$(postgres_tool psql -XAtc 'select name from public.kysely_migration order by name collate "C"') &&
    [[ $wanted == "$applied" ]]
}

snapshot_for_update() {
  # Only the updater holding the Home lock writes here. A restart can discard a
  # partial copy even if power failed during an online dump, before update.pending.
  local partial="$home_dir/releases/database.dump.new"
  # The pinned PostgreSQL image reads and writes zstd archives. Default gzip keeps
  # writers offline for most of an update with migrations.
  postgres_tool pg_dump --format=custom --compress=zstd:1 > "$partial" &&
    [[ -s "$partial" ]] && publish_file "$partial" "$1/database.dump" && return 0
  rm -f -- "$partial"
  return 1
}

# A Host that started and exited by itself or stayed unhealthy is evidence to
# compare with another Home. Exclude failed creates, other images and kills.
candidate_host_failed() {
  local host image id
  host=$(host_container) && image=$(sed -n 's/^OPENSTEER_HOME_HOST_IMAGE=//p' "$release_dir/images.env") &&
    id=$(docker image inspect --format '{{.Id}}' "$image") && [[ $id =~ ^sha256:[0-9a-f]{64}$ ]] &&
    docker inspect --format '{"Image":{{json .Image}},"State":{{json .State}}}' "$host" |
      jq -e --arg id "$id" '.Image == $id and (.State |
        .OOMKilled == false and .Error == "" and (.StartedAt | test("^[1-9]")) and
        ((.Status == "exited" and .ExitCode >= 0 and .ExitCode < 125) or
         (.Status == "running" and .Health.Status == "unhealthy")))' >/dev/null
}

# Check the dependencies while the candidate's containers still exist.
update_machine_healthy() {
  local root disk free answer
  root=$(docker info --format '{{.DockerRootDir}}') || return 1
  for disk in "$home_dir" "$root"; do
    free=$(df -Pm -- "$disk" | awk 'NR == 2 { print $4 }') &&
      [[ $free =~ ^[0-9]+$ ]] && ((free >= 256)) || return 1
  done
  answer=$(postgres_tool psql -XAtc 'select 1') && [[ $answer == 1 ]]
}

# A migration runs with no network and no Host. The marker means a migration could have
# committed but no work could have started. If it changed the database, finish switching
# before the first live start. Otherwise keep the usual live check, preserving any writes.
gate_release() {
  local pid result
  if [[ ${OPENSTEER_HOME_UPDATING:-} == 1 ]]; then
    [[ -s "$release_dir/database.dump" ]] && durable_marker "$release_dir/database.undo" ||
      fail 'The database copy could not be recorded.'
    if result=$(compose_adopt=true compose run --rm -T --no-deps host node dist/deployment-transfer.js check-update); then
      case $result in
        changed) return 0 ;;
        unchanged) rm -- "$release_dir/database.undo" && sync "$release_dir" || fail 'Could not finish the database check.' ;;
        *) fail 'The new release did not report its database check.' ;;
      esac
    else
      if [[ $? == 1 && $result == migration-failed && -f "$home_dir/managed" ]] && update_machine_healthy; then
        echo 'The new release failed during a database migration.' >&2
        exit 6
      fi
      fail 'The new release could not update the database.'
    fi
  fi
  if ! start_pod gate; then
    if [[ -n ${OPENSTEER_HOME_UPDATING:-} && -f "$home_dir/managed" ]] &&
      candidate_host_failed && update_machine_healthy; then
      echo 'The new Host started but did not stay healthy.' >&2
      exit 6
    fi
    fail 'The new release did not start.'
  fi
  pid=$(host_pid) || fail 'The new release has no running Host.'
  check_firewall "$pid" || fail "The new release's firewall check failed."
  pod_healthy "$(pod_snapshot)" || fail "The new release's services are not all healthy."
}

# Older releases read only the first line. Always name the original update in that
# order, even when undoing it. After a rollback the older release then sees its own
# uncommitted update: it stops the pod and clears the journal, keeping update.failed.
write_switch() {
  if [[ -z ${3:-} ]]; then
    printf '%s %s\n' "${1##*/}" "${2##*/}"
  else
    printf '%s %s\nrollback\n' "${2##*/}" "${1##*/}" &&
      { [[ ! -f "$home_dir/update.failed" ]] || cat "$home_dir/update.failed"; }
  fi
}

# The release we are returning to cannot be relied on to write either of these.
# Until current changes, the journal holds both old values for stop_switch.
prepare_rollback() {
  local failed="$home_dir/update.failed"
  switch_link "releases/${1##*/}" "$home_dir/previous" &&
    printf '%s\n' "$2" > "$failed.new" && publish_file "$failed.new" "$failed"
}

# If the pod is defined and started the same way on both releases, Compose can
# create a changed service before it stops the one it replaces. Keep the full
# handoff for other recipes, including ones that predate this startup order.
same_pod_recipe() {
  local file
  for file in "$release_dir"/{common.sh,opensteer-home,firewall.sh,compose*.yaml}; do
    cmp -s "$file" "$1/${file##*/}" || return 1
  done
}

# A running Cloud Computer's PostgreSQL has no network. Stop every service that
# can write to it, then check both sides of the socket: a backend can still be
# finishing a request after its client has gone. A stopped Home, an older Compose
# that stopped everything, or an outstanding query takes the full restart path.
stop_for_switch() {
  local snapshot clients
  if [[ -n ${OPENSTEER_HOME_UPDATING:-} && -f $home_dir/personal-linux ]]; then
    if [[ $OPENSTEER_HOME_UPDATING == 0 ]] && same_pod_recipe "$1"; then return 0; fi
    compose down "${services[@]}" || return
    snapshot=$(pod_snapshot) || return
    case $snapshot in
      *$'\n'*) return 1 ;;
      'postgres running healthy '*)
        if clients=$(postgres_tool psql -XAtc "select count(*) from pg_stat_activity
          where backend_type = 'client backend' and pid <> pg_backend_pid()") && [[ $clients == 0 ]]; then
          return 0
        fi ;;
      '' | 'postgres '*) ;;
      *) return 1 ;;
    esac
  fi
  compose down && { [[ ${OPENSTEER_HOME_UPDATING:-} != 1 ]] ||
    compose up -d --wait --wait-timeout 240 --pull never postgres; }
}

# say_updating FROM: the running Host hears that it stops for an update, so that every app says so
# instead of that Opensteer doesn't respond. Only the release whose code this is is known to listen
# (apps/host/src/main.ts): for any other Host the signal could be its end. It holds nothing up.
say_updating() {
  local host
  if [[ -n ${OPENSTEER_HOME_UPDATING:-} && $1 -ef $release_dir ]] && host=$(host_container); then
    docker kill --signal SIGUSR2 "$host" > /dev/null 2>&1 || :
  fi
}

# cutover FROM TO [ROLLBACK_RECORD]: the switch from the running release FROM to the prepared TO: update.pending is
# written, FROM stops what must stop, TO starts with its own code and passes its gate, and
# `current` is renamed to TO: the commit. Returns 0 when TO is current; 1 when TO's own gate
# rejected it and FROM is current, TO stopped (the caller starts FROM); 5 when the switch itself
# failed otherwise (stopping FROM, a sync, the rename), FROM current and TO stopped; 2 when nothing
# changed; 3 when the next start must finish going back; 4 when TO is current but what follows the
# switch is not finished. 6 is like 1 with evidence the candidate ran and failed.
cutover() {
  local from=$1 to=$2 pending="$home_dir/update.pending"
  # What a record or the link names is on disk before it is named.
  if ! { sync -f -- "$to" && write_switch "$@" > "$pending.new" &&
    publish_file "$pending.new" "$pending"; }; then
    rm -f -- "$pending.new" "$pending"
    [[ -e $pending ]] && return 3
    return 2
  fi
  local rejected=0
  if [[ ${stopped_trial:-false} == true ]]; then
    # Keep PostgreSQL and the stopped Host's data mount until the copy is
    # checked. No live migration has run yet. The usual journal covers a cut.
    echo 'Stopping the Home to try this database change for up to 15 minutes.'
    if ! { remember_trial_stop "$identity" &&
      release_dir=$from compose stop "${services[@]}" &&
      { run_release "$to" release-trial || { rejected=$?; false; }; } &&
      confirm_release after-trial; }; then
      release_dir=$from stop_switch || return 3
      ((rejected == 78)) && return 6
      return 5
    fi
  fi
  say_updating "$from"
  if ! { release_dir=$from stop_for_switch "$to" &&
    { [[ ${OPENSTEER_HOME_UPDATING:-} != 1 ]] || release_dir=$from snapshot_for_update "$to"; } &&
    { run_release "$to" release-gate || { rejected=$?; false; }; } &&
    sync -f -- "$to" && { [[ -z ${3:-} ]] || prepare_rollback "$from" "$3"; } &&
    switch_link "releases/${to##*/}" "$home_dir/current"; } && [[ $(current_release) != "$to" ]]; then
    release_dir=$from stop_switch || return 3
    ((rejected == 6)) && [[ -n ${OPENSTEER_HOME_UPDATING:-} ]] && return 6
    ((rejected)) && return 1
    return 5
  fi
  # TO is current (the words follow the link, also when its sync failed); until what follows the
  # switch is finished, no other switch starts.
  finish_switch || return 4
}

# stop_switch: a switch that did not commit is undone: the Home's whole Compose project stops with
# the current release's files (--remove-orphans; volumes kept); the caller starts that release.
stop_switch() {
  local pending="$home_dir/update.pending" failed="$home_dir/update.failed" previous direction
  compose down --remove-orphans || return
  direction=$(sed -n '2p' "$pending") || return
  if [[ $direction == rollback ]]; then
    read -r previous _ < "$pending" && switch_link "releases/$previous" "$home_dir/previous" &&
      sed '1,2d' "$pending" > "$failed.new" || return
    if [[ -s $failed.new ]]; then
      publish_file "$failed.new" "$failed" || return
    else
      rm -f -- "$failed" "$failed.new" && sync "$home_dir" || return
    fi
  else
    local from to candidate
    read -r from to < "$home_dir/update.pending" && [[ $(current_release) == "$home_dir/releases/$from" &&
      $to =~ ^[a-zA-Z0-9._-]+$ && $to != . && $to != .. ]] || return 1
    candidate="$home_dir/releases/$to"
    if [[ -e "$candidate/database.undo" ]]; then
      # Recreate the whole database from the maintenance database. That removes objects added
      # by the migration and works again even if power failed just after DROP DATABASE.
      [[ -s "$candidate/database.dump" ]] &&
        compose up -d --wait --wait-timeout 240 --pull never postgres &&
        compose exec -T postgres sh -ec '
          export PGPASSWORD="$(cat "$POSTGRES_PASSWORD_FILE")"
          exec pg_restore --host=/var/run/postgresql --username="$POSTGRES_USER" --dbname=postgres \
            --clean --if-exists --create --exit-on-error
        ' < "$candidate/database.dump" &&
        compose down && rm -- "$candidate/database.undo" && sync "$candidate" || return 1
    fi
  fi
  rm -f -- "$pending" && sync "$home_dir"
}

# finish_switch: after a commit the release before stays as `previous`, the way back;
# older ones go with their images. None of it undoes the commit; until it is done, no other switch
# starts, and the next start tries it again.
finish_switch() {
  local pending="$home_dir/update.pending" from to direction
  [[ -f $pending ]] || return 0
  direction=$(sed -n '2p' "$pending") || return
  if [[ $direction == rollback ]]; then
    sync "$home_dir" || return
  else
    read -r from to < "$pending" && [[ -d "$home_dir/releases/$from" ]] &&
      switch_link "releases/$from" "$home_dir/previous" || return
    rm -f -- "$home_dir/update.failed" "$home_dir/update.trial.wait" "$home_dir/update.trial.stop" || return
  fi
  # The link is durable. Nothing may put a pre-update dump over work on this release.
  if [[ -e "$home_dir/current/database.undo" ]]; then
    rm -- "$home_dir/current/database.undo" && sync "$home_dir/current" || return
  fi
  prune_releases
  rm -f -- "$pending" && sync "$home_dir"
}

# recover_switch: a switch a stop left halfway, decided by `current` alone: FROM goes back, TO finishes.
recover_switch() {
  local pending="$home_dir/update.pending" from to current direction
  if [[ -e "$home_dir/update.trial" ]]; then
    # shellcheck source=deploy/home/update-trial.sh
    source "$release_dir/update-trial.sh"
    remove_update_trial || echo 'Could not remove a stopped trial. The next pass will try again.' >&2
  fi
  # Only a published database.dump can be needed to undo a migration.
  [[ ! -e "$home_dir/releases/database.dump.new" ]] || rm -f -- "$home_dir/releases/database.dump.new" || return
  [[ -e $pending || -L $pending ]] || return 0
  current=$(current_release) || return
  direction=$(sed -n '2p' "$pending") || return
  if [[ $direction == rollback ]]; then
    read -r to from < "$pending" || from=''
  else
    read -r from to < "$pending" || from=''
  fi
  case ${current##*/} in
    "$to")
      sync "$home_dir" || return
      finish_switch || echo 'The last update is made; what follows it is finished at the next start.' >&2 ;;
    "$from")
      stop_switch || return
      echo 'An update stopped before it switched releases: the Home runs its previous release.' ;;
    *) recovery_needs_operator "$pending" ;;
  esac
}

# prune_releases [RELEASE…]: removes each release (all of them by default) that neither `current`,
# `previous`, an unfinished switch nor a failed release's memory names, with the images only it ran.
# A failure is said, never fatal, and tried again later.
prune_releases() {
  local keep=' ' kept='' link dir
  for link in current previous; do
    if [[ -L "$home_dir/$link" ]]; then keep+="$(readlink -- "$home_dir/$link") "; fi
  done
  # A switch not finished keeps both its releases; releases that failed their gate keep their
  # directories, with their dumps, until another release commits.
  if [[ -f "$home_dir/update.pending" ]]; then keep+="$(sed -En '1s,([^ ]+),releases/\1,gp' "$home_dir/update.pending") "; fi
  if [[ -f "$home_dir/update.failed" ]]; then keep+="$(awk '{ printf "releases/%s ", $1 }' "$home_dir/update.failed") "; fi
  # What the kept releases name, by id and by name: never removed.
  for dir in $keep; do
    kept+=$(cat "$home_dir/$dir/images.ids" "$home_dir/$dir/images.used" 2>/dev/null || :)$'\n'
    kept+=$(sed -n 's/^OPENSTEER_HOME_[A-Z_]*_IMAGE=/- /p' "$home_dir/$dir/images.env" 2>/dev/null || :)$'\n'
  done
  if (($# == 0)); then rm -f -- "$home_dir/releases/".manifest.*; set -- "$home_dir/releases"/*/; fi
  for dir in "$@"; do
    dir=${dir%/}
    [[ $keep != *" releases/${dir##*/} "* ]] || continue
    forget_release "$dir" "$kept" || echo "An earlier release is kept to be removed later: ${dir##*/}" >&2
  done
  return 0
}

# forget_release RELEASE KEPT: removes a release and the image names it pulled or made that no kept
# release uses (KEPT: "ID NAME" lines); when one cannot be removed, or Docker cannot say whether
# it is gone, the release stays, to try again later.
forget_release() {
  local id name gone
  while read -r id name; do
    [[ -n $name ]] || continue
    # Never a name or an image a kept release uses; only the name this Home pulled or made, never
    # by id: an image goes only when nothing else names it.
    awk -v id="$id" -v name="$name" '$2 == name || (id != "-" && $1 == id) { found = 1 } END { exit !found }' <<< "$2" &&
      continue
    docker image rm -- "$name" >/dev/null 2>&1 && continue
    gone=$(docker image inspect -- "$name" 2>&1 >/dev/null) && return 1
    [[ $gone == *"No such image"* ]] || return 1
  done < <(cat "$1/images.ids" 2>/dev/null || :)
  rm -rf -- "$1"
}

# install_units: the units the current release writes, written where they differ (an install).
install_units() {
  [[ -d /run/systemd/system || -n ${OPENSTEER_HOME_UNIT_DIR:-} ]] || return 0
  "$(current_release)/install-scheduler.sh" "$home_dir" "$(installed_unit_prefix)"
}

# refresh_units: the installed units follow what the current release writes, where they differ. A
# Home installed without units (--prepare) gets none from a start or an update.
refresh_units() {
  [[ -f "${OPENSTEER_HOME_UNIT_DIR:-/etc/systemd/system}/$(installed_unit_prefix).service" ]] || return 0
  install_units
}

# The installer run again by hand on an installed Home: it changes nothing unless the whole release
# is prepared beside the running one, and refuses a managed or claimed Home, another name, another
# TLS choice, or --local-images without a manifest. Then the Home switches to it (cutover).
rerun_installed_home() {
  local hostname=$1 manifest=$2 local_images=$3 local_tls=$4 source=$5 prepare=${6:-false}
  local configured state local_mode fetch_mode tls installed_tls from to='' running=false status=0 release_dir
  local unchanged='Nothing was changed.'
  release_dir=$(current_release) || fail "This Home has no current release. $unchanged"
  from=$release_dir
  configured=$(compose config --format json | jq -er .services.gateway.environment.OPENSTEER_HOME_HOSTNAME) ||
    fail "The installed Home's configuration could not be read. $unchanged"
  [[ $hostname == "$configured" ]] || fail "This installation already uses $configured. $unchanged"
  [[ ! -e "$home_dir/managed" ]] ||
    fail "This Home is managed by its Opensteer account; the installer run by hand does not change it. $unchanged"
  if [[ -z $manifest ]] && $local_images; then
    fail "--local-images applies to the release given with --manifest. $unchanged"
  fi
  if $local_tls; then tls=internal; else tls=public; fi
  installed_tls=public
  if grep -qx 'tls internal' "$home_dir/tls.caddy"; then installed_tls=internal; fi
  [[ $tls == "$installed_tls" ]] ||
    fail "This Home was installed $([[ $installed_tls == internal ]] && echo with || echo without) --local, and the installer does not change that. $unchanged"
  state=$(installed_claim_state) ||
    fail "Could not tell whether this Home was claimed. Start it with: sudo opensteer-home start. Or remove it with: sudo opensteer-home uninstall --purge. $unchanged"
  [[ $state == required ]] ||
    fail "This Home is already claimed, so the installer will not change it. Change its release with: sudo opensteer-home update ${manifest:-MANIFEST.json}. Or remove it with: sudo opensteer-home uninstall --purge. $unchanged"

  recover_switch && [[ ! -e "$home_dir/update.pending" ]] ||
    fail "The last switch of releases is not finished yet; start the Home first: sudo opensteer-home start. $unchanged"
  to=$(install_release "$source") || fail "The release could not be written. $unchanged"
  # refuse MESSAGE: nothing of the new release stays.
  refuse() { prune_releases "$to"; fail "$1 $unchanged"; }
  if [[ -n $manifest ]]; then
    (release_to_env "$manifest" "$to/images.env" false) || refuse 'The release could not be written.'
    local_mode=$local_images fetch_mode=$local_images
  else
    # The running release's images, as they are on this machine: nothing is asked of a registry.
    cp -- "$from/images.env" "$to/images.env" && cp -- "$(release_named "$from")" "$to/release.env" ||
      refuse 'The release could not be written.'
    local_mode=$(uses_local_images) fetch_mode=true
  fi
  release_dir=$to plan_inventory "$fetch_mode" && release_dir=$to fetch_release_images "$to/images.env" "$fetch_mode" ||
    refuse "The release's images could not be obtained."
  release_dir=$to pin_release || refuse "The release's images are not all on this machine."
  release_dir=$to install_sandbox_policies || refuse "The release's sandbox policies could not be read."
  if [[ -n $(compose ps -q host 2>/dev/null) ]]; then running=true; fi
  cutover "$from" "$to" || status=$?
  if ((status == 2)); then refuse 'The switch could not be recorded.'; fi
  ((status != 4)) || fail 'The Home runs the new release; what follows the switch is finished at the next start: sudo opensteer-home start.'
  if ((status != 0)); then
    echo 'The new release did not start. Putting the previous one back.' >&2
    ((status == 1 || status == 5)) || fail 'The previous one is not back yet: the next start puts it back.'
    if $running && ! own_home active; then fail 'The previous release did not start again either. See: sudo opensteer-home logs host'; fi
    fail 'The Home is back on its previous release.'
  fi
  release_dir=$to
  if [[ $local_mode == true ]]; then touch "$home_dir/local-images"; else rm -f -- "$home_dir/local-images"; fi
  # Its units (a first install cut short before it wrote them gets them here): no success without
  # them, unless it is prepared without units.
  $prepare || install_units ||
    fail "The Home runs the new release, but its units could not be written; run this installer again."
  echo "This Home was never claimed. It now runs release $(sed -n 's/^OPENSTEER_HOME_VERSION=//p' "$to/images.env")."
  if [[ -f "$home_dir/setup-link.pending" ]]; then
    print_setup_link "$(cat "$home_dir/setup-link.pending")"
    rm -f -- "$home_dir/setup-link.pending"
  else
    echo 'The setup link printed by the first install still works. Run sudo opensteer-home setup-link for a new one.'
  fi
}

print_setup_link() {
  local host
  host=$(compose config --format json | jq -er .services.gateway.environment.OPENSTEER_HOME_HOSTNAME)
  printf 'https://%s/setup#token=%s\n' "$host" "$1"
}
