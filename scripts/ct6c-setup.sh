#!/bin/sh
# spar CT-6c setup: run confined players as their own hidden macOS users.
#
# Run once by the owner, as root, from a copy fetched at one exact merged commit, for example:
#   sudo sh -c 'curl -fsSL https://raw.githubusercontent.com/spar-ai-app/spar/<commit>/scripts/ct6c-setup.sh \
#     -o /var/root/ct6c-setup.sh && sh /var/root/ct6c-setup.sh --owner <name>'
# spar players confine-setup prints that line with the commit and name filled in.
#
# Safe to run again: it changes nothing that is already right. --uninstall removes everything it made.
# --print-sudoers --owner <name> prints the sudoers drop-in and needs no root (used by the tests).
# The launcher source and the player profile are embedded below, so nothing is read from any checkout.
set -eu
umask 022
PATH=/usr/bin:/bin:/usr/sbin:/sbin
export PATH

LAUNCHER=/Library/PrivilegedHelperTools/spar-player-launch
ROOT="/Library/Application Support/spar"
HOMES=/private/var/spar/home
SUDOERS=/etc/sudoers.d/spar-player
# Every user and group this script made, one per line ("user:NAME" or "group:NAME"), root-owned. Setup
# never takes over an account it did not make, and uninstall removes only what is listed here.
RECORD="$ROOT/install-record"
POOL="_sparclaude1 _sparclaude2 _sparclaude3 _sparclaude4 _sparcodex1 _sparcodex2 _sparcodex3 _sparcodex4"
KEYS=_sparkeys

die() { echo "ct6c-setup: $*" >&2; exit 1; }
say() { echo "ct6c-setup: $*"; }

mode=install
owner=
while [ $# -gt 0 ]; do
  case "$1" in
    --owner) [ $# -ge 2 ] || die "--owner needs a name"; owner=$2; shift 2 ;;
    --uninstall) mode=uninstall; shift ;;
    --print-sudoers) mode=print; shift ;;
    *) die "unknown option $1" ;;
  esac
done

valid_owner() {
  case "$1" in
    ''|root|_spar*|-*|*[!a-z0-9_.-]*) return 1 ;;
    [a-z_]*) return 0 ;;
    *) return 1 ;;
  esac
}

sudoers_text() {
  printf 'Defaults!%s env_reset, !env_keep, !setenv\n' "$LAUNCHER"
  printf '%s ALL=(%s,%s) NOPASSWD: %s\n' "$owner" "$(echo $POOL | tr ' ' ',')" "$KEYS" "$LAUNCHER"
}

if [ "$mode" = print ]; then
  valid_owner "$owner" || die "give the owner's short user name with --owner"
  sudoers_text
  exit 0
fi

[ "$(id -u)" = 0 ] || die "run this with sudo"
[ "$mode" = uninstall ] || valid_owner "$owner" || die "give the owner's short user name with --owner"

provider_of() { case "$1" in _sparclaude*) echo claude ;; _sparcodex*) echo codex ;; esac; }

free_id() {
  i=350
  while [ $i -lt 500 ]; do
    if [ -z "$(dscl . -search /Users UniqueID $i 2>/dev/null)" ] && [ -z "$(dscl . -search /Groups PrimaryGroupID $i 2>/dev/null)" ]; then
      echo $i; return 0
    fi
    i=$((i + 1))
  done
  die "no free hidden user id between 350 and 499"
}

check_record() {
  [ ! -e "$RECORD" ] && return 0
  [ -f "$RECORD" ] && [ ! -L "$RECORD" ] && [ "$(stat -f %u "$RECORD")" = 0 ] || die "$RECORD is not a root-owned file"
}
recorded() { [ -f "$RECORD" ] && grep -qx "$1" "$RECORD"; }
record() { recorded "$1" || echo "$1" >> "$RECORD"; }

ensure_group() {
  if dscl . -read "/Groups/$1" PrimaryGroupID >/dev/null 2>&1; then
    recorded "group:$1" || die "a group named $1 already exists and spar did not make it; spar will not take it over"
  else
    gid=${2:-$(free_id)}
    dscl . -create "/Groups/$1"
    dscl . -create "/Groups/$1" PrimaryGroupID "$gid"
    dscl . -create "/Groups/$1" RealName "spar $1"
    dscl . -create "/Groups/$1" Password '*'
    record "group:$1"
    say "made group $1"
  fi
}

ensure_user() {
  u=$1 home=$2
  if ! dscl . -read "/Users/$u" UniqueID >/dev/null 2>&1; then
    uid=$(free_id)
    ensure_group "$u" "$uid"
    dscl . -create "/Users/$u"
    dscl . -create "/Users/$u" UniqueID "$uid"
    record "user:$u"
    say "made user $u"
  else
    recorded "user:$u" || die "a user named $u already exists and spar did not make it; spar will not take it over"
    ensure_group "$u" "$(dscl . -read "/Users/$u" UniqueID | awk '{print $2}')"
  fi
  dscl . -create "/Users/$u" PrimaryGroupID "$(dscl . -read "/Groups/$u" PrimaryGroupID | awk '{print $2}')"
  dscl . -create "/Users/$u" UserShell /usr/bin/false
  dscl . -create "/Users/$u" NFSHomeDirectory "$home"
  dscl . -create "/Users/$u" RealName "spar player $u"
  dscl . -create "/Users/$u" Password '*'
  dscl . -create "/Users/$u" IsHidden 1
}

set_members() {
  group=$1; shift
  dscl . -delete "/Groups/$group" GroupMembership >/dev/null 2>&1 || true
  for m in "$@"; do dscl . -append "/Groups/$group" GroupMembership "$m"; done
}

# Groups that grant real power. A pool user is never in one, even when every account is. Kept equal to
# PRIVILEGED in lib/ct6c/launcher.c (test/ct6c.js checks).
PRIVILEGED="admin wheel staff operator _developer _lpadmin procmod procview certusers _analyticsusers nobody nogroup kmem sys tty daemon bin mail network dialer _www _appserveradm _appserverusr _appstore access_bpf com.apple.access_ssh com.apple.access_ssh-disabled com.apple.access_screensharing com.apple.access_remote_ae com.apple.access_ftp com.apple.access_disabled com.apple.access_loginwindow com.apple.access_smb com.apple.access_afp com.apple.local.ard_admin com.apple.local.ard_interact com.apple.local.ard_manage com.apple.local.ard_reports"

is_member() { dsmemberutil checkmembership -U "$1" -G "$2" 2>/dev/null | grep -q 'is a member'; }
is_privileged() { for p in $PRIVILEGED; do [ "$1" = "$p" ] && return 0; done; return 1; }

# Groups every local account is in: macOS nests everyone or localaccounts into some built-in groups (Print
# Operator, a Public Folder share). Read from each group's own nested groups, privileged ones left out.
# Written as "<gid> <name>" lines; the launcher allows these and nothing else beyond its fixed groups.
shared_groups() {
  everyone_id=$(dscl . -read /Groups/everyone GeneratedUID | awk '{print $2}')
  local_id=$(dscl . -read /Groups/localaccounts GeneratedUID | awk '{print $2}')
  [ -n "$everyone_id" ] && [ -n "$local_id" ] || die "cannot read the everyone and localaccounts groups"
  count=0
  for g in $(dscl . -list /Groups); do
    case "$g" in everyone|localaccounts) continue ;; esac
    nested=$(dscl . -read "/Groups/$g" NestedGroups 2>/dev/null | sed 's/^NestedGroups://')
    shared=no
    for id in $nested; do [ "$id" = "$everyone_id" ] || [ "$id" = "$local_id" ] && shared=yes; done
    [ $shared = yes ] || continue
    # spar's own groups are its boundaries: one that every account is in is broken, not shared.
    case "$g" in _spar*|spar-owner) die "group $g contains everyone or localaccounts; remove that nesting and run setup again" ;; esac
    is_privileged "$g" && continue
    gid=$(dscl . -read "/Groups/$g" PrimaryGroupID | awk '{print $2}')
    # Only lines the launcher accepts, or it would refuse every player.
    case "$gid" in ''|*[!0-9]*) die "cannot read the id of group $g" ;; esac
    [ ${#gid} -le 9 ] || die "group $g has an id the launcher cannot read"
    case "$g" in *[!A-Za-z0-9._-]*) die "group $g has a name the launcher cannot read" ;; esac
    [ ${#g} -le 63 ] || die "group $g has a name the launcher cannot read"
    count=$((count + 1))
    [ $count -le 128 ] || die "too many groups contain everyone or localaccounts"
    printf '%s %s\n' "$gid" "$g"
  done
}

# Every group a user is in, read the way the kernel decides it (nested and GUID membership included).
# Besides the groups named, only groups listed in shared-groups are allowed.
check_membership() {
  u=$1; shift
  for g in $(dscl . -list /Groups); do
    is_member "$u" "$g" || continue
    ok=no
    for allowed in "$@" everyone localaccounts; do [ "$g" = "$allowed" ] && ok=yes; done
    [ $ok = yes ] && continue
    is_privileged "$g" && die "$u is in group $g, which it must not be in"
    case "$g" in _spar*|spar-owner) die "$u is in group $g, which it must not be in" ;; esac
    grep -qxF "$(dscl . -read "/Groups/$g" PrimaryGroupID | awk '{print $2}') $g" "$ROOT/shared-groups" ||
      die "$u is in group $g, which it must not be in"
  done
}

# Stops players only for users spar made (listed in the record), never an account of the same name.
stop_players() {
  if [ -x "$LAUNCHER" ]; then
    for u in $POOL; do
      recorded "user:$u" || continue
      dscl . -read "/Users/$u" UniqueID >/dev/null 2>&1 && (cd / && sudo -n -u "$u" "$LAUNCHER" stop </dev/null >/dev/null 2>&1) || true
    done
  fi
}

if [ "$mode" = uninstall ]; then
  check_record
  [ -f "$RECORD" ] || die "no spar install record at $RECORD, so nothing was removed"
  # No new run can start once the sudoers rule is gone; then stop what is running.
  rm -f "$SUDOERS"
  stop_players
  # Every player process must be gone before its account goes.
  for u in $POOL; do
    if recorded "user:$u" && [ -n "$(ps -U "$u" -o pid= 2>/dev/null)" ]; then die "processes of $u are still running; nothing was removed"; fi
  done
  rm -f "$SUDOERS" "$LAUNCHER"
  for entry in $(grep '^user:' "$RECORD"); do dscl . -delete "/Users/${entry#user:}" >/dev/null 2>&1 || true; done
  for entry in $(grep '^group:' "$RECORD"); do dscl . -delete "/Groups/${entry#group:}" >/dev/null 2>&1 || true; done
  # The record stays until everything in it is gone, so a failed uninstall can be run again.
  for entry in $(grep '^user:' "$RECORD"); do
    dscl . -read "/Users/${entry#user:}" >/dev/null 2>&1 && die "could not delete ${entry#user:}; give Terminal Full Disk Access and run --uninstall again"
  done
  for entry in $(grep '^group:' "$RECORD"); do
    dscl . -read "/Groups/${entry#group:}" >/dev/null 2>&1 && die "could not delete group ${entry#group:}; run --uninstall again"
  done
  rm -rf "$ROOT" /private/var/spar
  visudo -c >/dev/null || die "sudoers check failed after uninstall"
  say "removed the spar player users, groups, folders, launcher and sudoers file"
  exit 0
fi

dscl . -read "/Users/$owner" UniqueID >/dev/null 2>&1 || die "no user named $owner"
owner_uid=$(id -u "$owner")
[ "$owner_uid" != 0 ] || die "the owner cannot be root"
# dscl puts a value with a space on its own line after the bare key, so take whatever follows the key.
owner_home=$(dscl . -read "/Users/$owner" NFSHomeDirectory | sed -e 's/^NFSHomeDirectory://' -e 's/^ *//' | grep -v '^$' | head -n 1)
[ -d "$owner_home" ] || die "cannot find the home folder of $owner"

# The install record lives in the root-owned spar folder, made first.
install -d -o root -g wheel -m 755 "$ROOT"
check_record
[ -e "$RECORD" ] || install -o root -g wheel -m 644 /dev/null "$RECORD"

# A re-run replaces the launcher, so nothing from an earlier install may still be running.
stop_players

# Users and groups.
ensure_group spar-owner
ensure_group _sparclaude
ensure_group _sparcodex
for u in $POOL; do ensure_user "$u" "$HOMES/$u"; done
ensure_user "$KEYS" /var/empty
set_members spar-owner "$owner"
set_members _sparclaude _sparclaude1 _sparclaude2 _sparclaude3 _sparclaude4 "$KEYS"
set_members _sparcodex _sparcodex1 _sparcodex2 _sparcodex3 _sparcodex4 "$KEYS"
dscacheutil -flushcache
shared_groups > "$ROOT/shared-groups.new"
chown root:wheel "$ROOT/shared-groups.new"
chmod 644 "$ROOT/shared-groups.new"
mv -f "$ROOT/shared-groups.new" "$ROOT/shared-groups"
for u in $POOL; do check_membership "$u" "$u" "_spar$(provider_of "$u")"; done
check_membership "$KEYS" "$KEYS" _sparclaude _sparcodex

# The owner's home stays closed to other users (macOS makes it 750 already; this keeps it that way).
chmod o-rwx "$owner_home"

# Folders, with the owners and modes the launcher checks on every run.
install -d -o root -g wheel -m 755 "$ROOT" "$ROOT/profiles" "$ROOT/runs" "$ROOT/creds" "$ROOT/home-template" \
  "$ROOT/home-template/claude" "$ROOT/home-template/codex" /private/var/spar "$HOMES" /Library/PrivilegedHelperTools
install -d -o "$owner" -g staff -m 755 "$ROOT/cli" "$ROOT/cli/claude" "$ROOT/cli/codex"
install -d -o "$KEYS" -g _sparclaude -m 750 "$ROOT/creds/claude"
install -d -o "$KEYS" -g _sparcodex -m 750 "$ROOT/creds/codex"
for u in $POOL; do
  install -d -o root -g wheel -m 755 "$ROOT/runs/$u"
  install -d -o "$owner" -g "$u" -m 750 "$ROOT/runs/$u/in"
  install -d -o "$u" -g spar-owner -m 2770 "$ROOT/runs/$u/out"
  chmod 2770 "$ROOT/runs/$u/out"
  install -d -o "$u" -g "$u" -m 700 "$HOMES/$u"
done

work=$(mktemp -d /var/root/spar-ct6c.XXXXXX)
trap 'rm -rf "$work"' EXIT
WORK_SB="$work/player.sb"
WORK_C="$work/launcher.c"
cat > "$WORK_SB" <<'SPAR_PLAYER_SB'
;; spar CT-6c player profile. Generated by lib/ct6c/profile.js; do not edit by hand.
(version 1)
(deny default)
(allow process-fork)
(allow signal (target same-sandbox))
(allow process-info* (target same-sandbox))
(allow sysctl-read (sysctl-name "kern.osversion") (sysctl-name "kern.osrelease") (sysctl-name "kern.ostype") (sysctl-name "kern.osproductversion") (sysctl-name "kern.osproductversioncompat") (sysctl-name "kern.osvariant_status") (sysctl-name "kern.version") (sysctl-name "kern.hostname") (sysctl-name "kern.boottime") (sysctl-name "kern.argmax") (sysctl-name "kern.ngroups") (sysctl-name "kern.usrstack64") (sysctl-name "kern.secure_kernel") (sysctl-name "kern.hv_vmm_present") (sysctl-name "kern.clockrate") (sysctl-name "kern.iossupportversion") (sysctl-name "kern.tcsm_available") (sysctl-name "kern.tcsm_enable") (sysctl-name "sysctl.proc_cputype") (sysctl-name "sysctl.proc_native") (sysctl-name "sysctl.proc_translated") (sysctl-name "vm.loadavg") (sysctl-name "vm.swapusage") (sysctl-name "security.mac.lockdown_mode_state") (sysctl-name-prefix "hw.") (sysctl-name-prefix "machdep.cpu.") (sysctl-name-prefix "kern.maxfiles") (sysctl-name-prefix "kern.maxproc") (sysctl-name-prefix "net.routetable."))
(allow file-read* (subpath "/System") (subpath "/usr") (subpath "/bin") (subpath "/sbin") (subpath "/Library") (subpath "/opt/homebrew") (subpath "/private/var/select") (subpath "/private/etc/ssl") (subpath "/dev/fd"))
(allow process-exec (literal "/bin/sh") (literal "/bin/bash") (literal "/bin/zsh") (literal "/bin/dash") (literal "/usr/bin/env") (literal "/usr/bin/true") (literal "/usr/bin/false") (literal "/bin/cat") (literal "/bin/ls") (literal "/bin/echo") (literal "/usr/bin/uname") (literal "/usr/bin/sw_vers") (literal "/usr/bin/head") (literal "/usr/bin/tail") (literal "/usr/bin/grep") (literal "/usr/bin/sed") (literal "/usr/bin/awk") (literal "/usr/bin/which") (literal "/usr/bin/curl") (literal "/usr/bin/git") (literal "/Library/Developer/CommandLineTools/usr/bin/git"))
(allow file-read* (literal "/") (literal "/dev/random") (literal "/dev/urandom") (literal "/dev/zero") (literal "/private/etc/hosts") (literal "/private/etc/ssl/cert.pem"))
(allow file-read* file-write* (literal "/dev/null"))
(allow mach-lookup (global-name "com.apple.trustd") (global-name "com.apple.trustd.agent") (global-name "com.apple.system.logger"))
(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd") (global-name "com.apple.security.agent") (global-name "com.apple.pasteboard.1"))
(deny file-read* process-exec (subpath (param "OWNER_HOME")) (subpath (param "ROOT")) (subpath "/Users") (subpath "/Volumes") (subpath "/Library/Keychains") (subpath "/private/tmp") (subpath "/private/var/tmp") (subpath "/private/var/folders") (subpath "/private/var/spar"))
(allow file-read-metadata (literal "/Library") (literal "/Library/Developer") (literal "/Library/Developer/CommandLineTools") (literal "/Library/Developer/CommandLineTools/usr") (literal "/Library/Developer/CommandLineTools/usr/bin") (literal "/bin") (literal "/dev") (literal "/opt") (literal "/private") (literal "/private/etc") (literal "/private/etc/ssl") (literal "/private/var") (literal "/usr") (literal "/usr/bin") (literal (param "ANC0")) (literal (param "ANC1")) (literal (param "ANC2")) (literal (param "ANC3")) (literal (param "ANC4")) (literal (param "ANC5")) (literal (param "ANC6")) (literal (param "ANC7")) (literal (param "ANC8")) (literal (param "ANC9")) (literal (param "ANC10")) (literal (param "ANC11")) (literal (param "ANC12")) (literal (param "ANC13")) (literal (param "ANC14")) (literal (param "ANC15")) (literal (param "ANC16")) (literal (param "ANC17")) (literal (param "ANC18")) (literal (param "ANC19")) (literal (param "ANC20")) (literal (param "ANC21")) (literal (param "ANC22")) (literal (param "ANC23")) (literal (param "ANC24")) (literal (param "ANC25")) (literal (param "ANC26")) (literal (param "ANC27")) (literal (param "ANC28")) (literal (param "ANC29")) (literal (param "ANC30")) (literal (param "ANC31")) (literal (param "ANC32")) (literal (param "ANC33")) (literal (param "ANC34")) (literal (param "ANC35")) (literal (param "ANC36")) (literal (param "ANC37")) (literal (param "ANC38")) (literal (param "ANC39")) (literal (param "ANC40")) (literal (param "ANC41")) (literal (param "ANC42")) (literal (param "ANC43")) (literal (param "ANC44")) (literal (param "ANC45")) (literal (param "ANC46")) (literal (param "ANC47")))
(allow file-read* (subpath (param "IN")))
(allow file-read* process-exec (subpath (param "CLI")))
(allow file-read* file-write* (subpath (param "OUT")) (subpath (param "HOME")))
(deny file-map-executable (subpath (param "OUT")) (subpath (param "HOME")) (subpath (param "IN")) (subpath "/private/tmp") (subpath "/private/var/folders"))
(allow file-map-executable (subpath (param "CLI")))
(deny process-exec (subpath (param "OUT")) (subpath (param "HOME")) (subpath (param "IN")) (subpath "/private/tmp") (regex #"/(gh|security|git-credential-[^/]*|osascript|pbpaste|pbcopy)$"))
(deny network*)
(allow network-outbound (remote ip (string-append "localhost:" (param "PORT"))))
SPAR_PLAYER_SB
cat > "$WORK_C" <<'SPAR_LAUNCHER_C'
/*
 * spar-player-launch: starts one confined spar player as a dedicated macOS pool user (CT-6c-1).
 *
 * Installed root-owned at /Library/PrivilegedHelperTools/spar-player-launch by scripts/ct6c-setup.sh,
 * which embeds an identical copy of this file. The owner runs it only through the sudoers drop-in:
 *   sudo -n -u <pool user> spar-player-launch run <run-id> | stop | clean | selftest
 *   sudo -n -u _sparkeys   spar-player-launch signin claude|codex
 * The target user is never an argument: it is the uid this program runs as. It never runs as root.
 *
 * Build: cc -O2 -Wall -Wextra -DSPAR_OWNER='"<owner>"' -o spar-player-launch launcher.c
 * Test build (test/ct6c.js only, never installed): add -DSPAR_TEST. Test mode reads its roots and its
 * pretend identity from SPAR_TEST_* variables, treats the caller's own uid as root and as every pool
 * user, and only ever signals processes whose executable lives under SPAR_TEST_ROOT.
 */
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <libproc.h>
#include <limits.h>
#include <membership.h>
#include <poll.h>
#include <pwd.h>
#include <signal.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/acl.h>
#include <sys/proc.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#ifndef SPAR_OWNER
#error "Build with -DSPAR_OWNER='\"<owner short name>\"'"
#endif

#define LAUNCHER_VERSION "1"
#define MAX_RUN_JSON (64 * 1024)
#define MAX_SECRET (64 * 1024)
#define MAX_ARGS 256
#define MAX_ARG_LEN (256 * 1024)
#define MAX_PIDS 16384
#define OUT_DISK_CAP (2LL * 1024 * 1024 * 1024)
#define NPROC_LIMIT 512
#define FSIZE_LIMIT (1LL * 1024 * 1024 * 1024)

static const char *const POOL[] = { "_sparclaude1", "_sparclaude2", "_sparclaude3", "_sparclaude4",
  "_sparcodex1", "_sparcodex2", "_sparcodex3", "_sparcodex4", NULL };
static const char *const TOOLS_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
static const char *const SANDBOX = "/usr/bin/sandbox-exec";

static char g_root[PATH_MAX] = "/Library/Application Support/spar";
static char g_home_root[PATH_MAX] = "/private/var/spar/home";
static char g_user[64];
static char g_provider[16];
static uid_t g_uid;

static void die(int code, const char *fmt, ...) {
  va_list ap;
  va_start(ap, fmt);
  fputs("spar-player-launch: ", stderr);
  vfprintf(stderr, fmt, ap);
  fputc('\n', stderr);
  va_end(ap);
  exit(code);
}

/* ---------- identity ---------- */

#ifdef SPAR_TEST
static const char *test_env(const char *name) {
  const char *v = getenv(name);
  if (!v || !*v) die(2, "test mode needs %s", name);
  return v;
}
static uid_t uid_of(const char *name) { (void)name; return getuid(); }
static gid_t gid_of(const char *name) { (void)name; return getgid(); }
static int is_root_uid(uid_t u) { return u == 0 || u == getuid(); }
#else
static uid_t uid_of(const char *name) {
  struct passwd *pw = getpwnam(name);
  if (!pw) die(3, "user %s is missing; run the CT-6c setup again", name);
  return pw->pw_uid;
}
static gid_t gid_of(const char *name) {
  struct group *gr = getgrnam(name);
  if (!gr) die(3, "group %s is missing; run the CT-6c setup again", name);
  return gr->gr_gid;
}
static int is_root_uid(uid_t u) { return u == 0; }
#endif

static int in_pool(const char *name) {
  for (int i = 0; POOL[i]; i++) if (strcmp(POOL[i], name) == 0) return 1;
  return 0;
}

static void load_identity(void) {
  g_uid = getuid();
  if (g_uid == 0 || geteuid() == 0) die(2, "refusing to run as root");
  if (geteuid() != g_uid) die(2, "refusing mixed user ids");
#ifdef SPAR_TEST
  snprintf(g_root, sizeof g_root, "%s/lib", test_env("SPAR_TEST_ROOT"));
  snprintf(g_home_root, sizeof g_home_root, "%s/home", test_env("SPAR_TEST_ROOT"));
  const char *name = test_env("SPAR_TEST_USER");
#else
  struct passwd *pw = getpwuid(g_uid);
  if (!pw) die(2, "unknown user id");
  const char *name = pw->pw_name;
  struct passwd *owner = getpwnam(SPAR_OWNER);
  if (owner && owner->pw_uid == g_uid) die(2, "refusing to run as the owner");
#endif
  if (strlen(name) >= sizeof g_user) die(2, "user name too long");
  strcpy(g_user, name);
  if (strcmp(name, "_sparkeys") == 0) strcpy(g_provider, "keys");
  else if (in_pool(name)) strcpy(g_provider, strncmp(name, "_sparclaude", 11) == 0 ? "claude" : "codex");
  else die(2, "refusing user %s: not a spar player user", name);
}

/* Allowed groups: own group, own provider group, everyone, localaccounts. Pure, so tests cover it. */
#define ALNUM "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
static int one_of(const char *s, const char *const *list);
static int match_chars(const char *s, const char *allowed, size_t min, size_t max);
static int open_chain(const char *path, uid_t alt, int leaf_any);

/* A group by id and name. */
typedef struct { gid_t gid; const char *name; } group_id;

/* Groups that grant real power. A pool user is never in one, even when every account is. */
static const char *const PRIVILEGED[] = { "admin", "wheel", "staff", "operator", "_developer", "_lpadmin", "procmod",
  "procview", "certusers", "_analyticsusers", "nobody", "nogroup", "kmem", "sys", "tty", "daemon", "bin", "mail",
  "network", "dialer", "_www", "_appserveradm", "_appserverusr", "_appstore", "access_bpf",
  "com.apple.access_ssh", "com.apple.access_ssh-disabled", "com.apple.access_screensharing", "com.apple.access_remote_ae",
  "com.apple.access_ftp", "com.apple.access_disabled", "com.apple.access_loginwindow", "com.apple.access_smb",
  "com.apple.access_afp", "com.apple.local.ard_admin", "com.apple.local.ard_interact", "com.apple.local.ard_manage",
  "com.apple.local.ard_reports", NULL };

/* A pool user may be in its own group and its provider group (_sparkeys in both provider groups), and in a
 * group every local account is in. macOS nests everyone or localaccounts into some built-in groups (Print
 * Operator, a Public Folder share). Setup reads each group's nested groups as root and lists those in
 * shared-groups; a group counts only when both its id and name are listed there and it grants nothing. */
static int groups_allowed(const group_id *groups, int n, const group_id *shared, int ns, const char *user,
                          const char *provider) {
  char provider_group[32];
  snprintf(provider_group, sizeof provider_group, "_spar%s", provider);
  for (int i = 0; i < n; i++) {
    const char *g = groups[i].name;
    if (strcmp(g, user) == 0 || strcmp(g, provider_group) == 0 || strcmp(g, "everyone") == 0 ||
        strcmp(g, "localaccounts") == 0) continue;
    if (strcmp(provider, "keys") == 0 && (strcmp(g, "_sparclaude") == 0 || strcmp(g, "_sparcodex") == 0)) continue;
    if (one_of(g, PRIVILEGED)) return 0;
    /* spar's own groups are its boundaries: never shared, whatever is nested in them. */
    if (strncmp(g, "_spar", 5) == 0 || strcmp(g, "spar-owner") == 0) return 0;
    int listed = 0;
    for (int j = 0; j < ns; j++) if (shared[j].gid == groups[i].gid && strcmp(shared[j].name, g) == 0) listed = 1;
    if (!listed) return 0;
  }
  return 1;
}

/* The groups setup found every account in: root-owned, read-only, "<gid> <name>" per line. Missing means none. */
static int read_shared_groups(group_id *out, int max) {
  static char text[16384];
  int dir = open_chain(g_root, (uid_t)-1, 0);
  int fd = openat(dir, "shared-groups", O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  close(dir);
  if (fd < 0) {
    if (errno == ENOENT) return 0;
    die(3, "cannot read shared-groups: %s", strerror(errno));
  }
  struct stat st;
  if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode) || st.st_nlink != 1 || !is_root_uid(st.st_uid) ||
      (st.st_mode & (S_IWGRP | S_IWOTH)) || st.st_size >= (off_t)sizeof text)
    die(3, "shared-groups is not a root-owned, read-only file");
  ssize_t got = read(fd, text, sizeof text - 1);
  close(fd);
  if (got < 0 || got != st.st_size) die(3, "cannot read shared-groups");
  text[got] = 0;
  int n = 0;
  char *save = NULL;
  for (char *line = strtok_r(text, "\n", &save); line; line = strtok_r(NULL, "\n", &save)) {
    char *sp = strchr(line, ' ');
    if (!sp || n >= max) die(3, "shared-groups is malformed");
    *sp = 0;
    char *end = NULL;
    long gid = strtol(line, &end, 10);
    if (!*line || *end || gid < 0 || gid > 0x7fffffff || !match_chars(sp + 1, ALNUM "._-", 1, 63)) die(3, "shared-groups is malformed");
    out[n++] = (group_id){ (gid_t)gid, sp + 1 };
  }
  return n;
}

static void check_groups(void) {
  static group_id list[512], shared[128];
  int n = 0;
  int ns = read_shared_groups(shared, 128);
#ifdef SPAR_TEST
  /* name or name@gid (gid defaults to 0). */
  static char buf[4096];
  snprintf(buf, sizeof buf, "%s", test_env("SPAR_TEST_GROUPS"));
  for (char *t = strtok(buf, ","); t && n < 512; t = strtok(NULL, ",")) {
    char *at = strchr(t, '@');
    if (at) *at++ = 0;
    list[n++] = (group_id){ at ? (gid_t)atol(at) : 0, t };
  }
#else
  static char names[512][64];
  uuid_t uu;
  if (mbr_uid_to_uuid(g_uid, uu) != 0) die(3, "cannot read group membership");
  struct group *gr;
  setgrent();
  while ((gr = getgrent())) {
    uuid_t gu;
    int member = 0;
    if (mbr_gid_to_uuid(gr->gr_gid, gu) != 0 || mbr_check_membership(uu, gu, &member) != 0) {
      endgrent();
      die(3, "cannot read group membership");
    }
    if (!member) continue;
    if (n >= 512) { endgrent(); die(3, "user %s is in too many groups", g_user); }
    snprintf(names[n], sizeof names[n], "%s", gr->gr_name);
    list[n] = (group_id){ gr->gr_gid, names[n] };
    n++;
  }
  endgrent();
#endif
  if (!groups_allowed(list, n, shared, ns, g_user, g_provider)) die(3, "user %s is in a group it must not be in", g_user);
}

/* ---------- paths ---------- */

/* Open a directory by walking every component from "/" with O_NOFOLLOW. Each component must be owned
 * by root (or `alt`, when not (uid_t)-1) and must not be writable by group or others, except the leaf
 * when leaf_any is set. Returns the open leaf descriptor. */
static int open_chain(const char *path, uid_t alt, int leaf_any) {
  if (path[0] != '/') die(3, "path must be absolute");
  char copy[PATH_MAX];
  if (strlen(path) >= sizeof copy) die(3, "path too long");
  strcpy(copy, path);
  int fd = open("/", O_RDONLY | O_DIRECTORY);
  if (fd < 0) die(3, "cannot open /");
  char *save = NULL;
  char *part = strtok_r(copy + 1, "/", &save);
  while (part) {
    char *next = strtok_r(NULL, "/", &save);
    if (strcmp(part, ".") == 0 || strcmp(part, "..") == 0) die(3, "path has a dot component");
    int child = openat(fd, part, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    if (child < 0) die(3, "cannot open %s safely (%s)", path, strerror(errno));
    struct stat st;
    if (fstat(child, &st) != 0) die(3, "cannot check %s", path);
    int leaf = next == NULL;
    if (!(leaf && leaf_any)) {
      if (!is_root_uid(st.st_uid) && !(alt != (uid_t)-1 && st.st_uid == alt))
        die(3, "unsafe owner on a folder in %s", path);
      if (st.st_mode & (S_IWGRP | S_IWOTH)) die(3, "unsafe permissions on a folder in %s", path);
    }
    close(fd);
    fd = child;
    part = next;
  }
  return fd;
}

static void expect_dir(int fd, const char *what, uid_t uid, gid_t gid, mode_t mode) {
  struct stat st;
  if (fstat(fd, &st) != 0 || !S_ISDIR(st.st_mode)) die(3, "%s is not a folder", what);
  if (st.st_uid != uid || st.st_gid != gid || (st.st_mode & 07777) != mode)
    die(3, "%s has the wrong owner or mode", what);
}

static void path_join(char *out, size_t n, const char *a, const char *b) {
  if ((size_t)snprintf(out, n, "%s/%s", a, b) >= n) die(3, "path too long");
}

/* The owner's home must not be traversable by others, and no ACL may grant everyone, localaccounts,
 * a pool group or a pool user. */
static int acl_grants_players(const char *path) {
  acl_t acl = acl_get_link_np(path, ACL_TYPE_EXTENDED);
  if (!acl) return 0;
  acl_entry_t entry;
  int bad = 0;
  for (int id = ACL_FIRST_ENTRY; acl_get_entry(acl, id, &entry) == 0; id = ACL_NEXT_ENTRY) {
    acl_tag_t tag;
    if (acl_get_tag_type(entry, &tag) != 0 || tag != ACL_EXTENDED_ALLOW) continue;
    guid_t *q = acl_get_qualifier(entry);
    if (!q) continue;
    id_t who;
    int type;
    if (mbr_uuid_to_id(*(uuid_t *)q, &who, &type) == 0) {
      if (type == ID_TYPE_GID) {
        struct group *gr = getgrgid((gid_t)who);
        const char *g = gr ? gr->gr_name : "";
        if (who == 12 || who == 61 || strcmp(g, "_sparclaude") == 0 || strcmp(g, "_sparcodex") == 0 ||
            strncmp(g, "_spar", 5) == 0) bad = 1;
      } else if (type == ID_TYPE_UID) {
        struct passwd *pw = getpwuid((uid_t)who);
        if (pw && (in_pool(pw->pw_name) || strcmp(pw->pw_name, "_sparkeys") == 0)) bad = 1;
      }
    } else bad = 1;
    acl_free(q);
  }
  acl_free(acl);
  return bad;
}

static void check_owner_home(void) {
#ifdef SPAR_TEST
  const char *home = test_env("SPAR_TEST_OWNER_HOME");
#else
  struct passwd *pw = getpwnam(SPAR_OWNER);
  if (!pw) die(3, "owner account is missing");
  const char *home = pw->pw_dir;
#endif
  struct stat st;
  if (lstat(home, &st) != 0 || !S_ISDIR(st.st_mode)) die(3, "owner home is missing");
  if (st.st_mode & S_IXOTH) die(3, "owner home can be entered by other users; run chmod o-rwx on it");
  if (acl_grants_players(home)) die(3, "owner home has an ACL that lets other users in");
}

static void check_invariants(void) {
#ifndef SPAR_TEST
  int self = open_chain("/Library/PrivilegedHelperTools", (uid_t)-1, 0);
  struct stat st;
  if (fstatat(self, "spar-player-launch", &st, AT_SYMLINK_NOFOLLOW) != 0 || !S_ISREG(st.st_mode) ||
      st.st_uid != 0 || (st.st_mode & (S_IWGRP | S_IWOTH | S_ISUID | S_ISGID)))
    die(3, "the launcher itself is not root-owned and read-only");
  close(self);
#endif
  close(open_chain(g_root, (uid_t)-1, 0));
  char p[PATH_MAX];
  path_join(p, sizeof p, g_root, "profiles");
  int prof = open_chain(p, (uid_t)-1, 0);
  struct stat st2;
  if (fstatat(prof, "player.sb", &st2, AT_SYMLINK_NOFOLLOW) != 0 || !S_ISREG(st2.st_mode) ||
      !is_root_uid(st2.st_uid) || (st2.st_mode & (S_IWGRP | S_IWOTH)))
    die(3, "the player profile is not root-owned and read-only");
  close(prof);
  close(open_chain(g_home_root, (uid_t)-1, 0));
  check_owner_home();
  check_groups();
}

/* ---------- JSON (strict, small) ---------- */

typedef enum { J_NULL, J_BOOL, J_NUM, J_STR, J_ARR, J_OBJ } jtype;
typedef struct jval {
  jtype type;
  int b;
  long long num;
  char *str;          /* J_STR value, NUL-free */
  struct jval **items; /* J_ARR and J_OBJ values */
  char **keys;         /* J_OBJ keys */
  int n;
} jval;

typedef struct { const char *s; size_t i, n; int depth; } jp;

static void jws(jp *p) { while (p->i < p->n && strchr(" \t\r\n", p->s[p->i])) p->i++; }
static jval *jnew(jtype t) { jval *v = calloc(1, sizeof *v); if (!v) die(4, "out of memory"); v->type = t; return v; }

static int jhex(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}

static char *jstring(jp *p) {
  if (p->i >= p->n || p->s[p->i] != '"') return NULL;
  p->i++;
  size_t cap = 64, len = 0;
  char *out = malloc(cap);
  if (!out) die(4, "out of memory");
  while (p->i < p->n) {
    unsigned char c = (unsigned char)p->s[p->i++];
    if (c == '"') { out[len] = 0; return out; }
    if (c < 0x20) break;
    if (len + 8 >= cap) { cap *= 2; out = realloc(out, cap); if (!out) die(4, "out of memory"); }
    if (c != '\\') { out[len++] = (char)c; continue; }
    if (p->i >= p->n) break;
    char e = p->s[p->i++];
    const char *map = "\"\\/bfnrt", *to = "\"\\/\b\f\n\r\t";
    const char *at = strchr(map, e);
    if (e && at) { out[len++] = to[at - map]; continue; }
    if (e != 'u' || p->i + 4 > p->n) break;
    unsigned cp = 0;
    for (int k = 0; k < 4; k++) { int h = jhex(p->s[p->i++]); if (h < 0) { free(out); return NULL; } cp = cp * 16 + (unsigned)h; }
    if (cp == 0 || (cp >= 0xD800 && cp <= 0xDFFF)) break; /* no NUL, no surrogates */
    if (cp < 0x80) out[len++] = (char)cp;
    else if (cp < 0x800) { out[len++] = (char)(0xC0 | (cp >> 6)); out[len++] = (char)(0x80 | (cp & 0x3F)); }
    else { out[len++] = (char)(0xE0 | (cp >> 12)); out[len++] = (char)(0x80 | ((cp >> 6) & 0x3F)); out[len++] = (char)(0x80 | (cp & 0x3F)); }
  }
  free(out);
  return NULL;
}

static jval *jvalue(jp *p);

static jval *jcontainer(jp *p, int obj) {
  if (++p->depth > 64) return NULL;
  jval *v = jnew(obj ? J_OBJ : J_ARR);
  p->i++;
  jws(p);
  if (p->i < p->n && p->s[p->i] == (obj ? '}' : ']')) { p->i++; p->depth--; return v; }
  for (;;) {
    char *key = NULL;
    if (obj) {
      jws(p);
      key = jstring(p);
      if (!key) return NULL;
      for (int k = 0; k < v->n; k++) if (strcmp(v->keys[k], key) == 0) return NULL; /* duplicate key */
      jws(p);
      if (p->i >= p->n || p->s[p->i++] != ':') return NULL;
    }
    jval *item = jvalue(p);
    if (!item) return NULL;
    v->items = realloc(v->items, sizeof *v->items * (size_t)(v->n + 1));
    if (obj) v->keys = realloc(v->keys, sizeof *v->keys * (size_t)(v->n + 1));
    if (!v->items || (obj && !v->keys)) die(4, "out of memory");
    if (obj) v->keys[v->n] = key;
    v->items[v->n++] = item;
    jws(p);
    if (p->i >= p->n) return NULL;
    char c = p->s[p->i++];
    if (c == ',') continue;
    if (c == (obj ? '}' : ']')) { p->depth--; return v; }
    return NULL;
  }
}

static jval *jvalue(jp *p) {
  jws(p);
  if (p->i >= p->n) return NULL;
  char c = p->s[p->i];
  if (c == '{' || c == '[') return jcontainer(p, c == '{');
  if (c == '"') { char *s = jstring(p); if (!s) return NULL; jval *v = jnew(J_STR); v->str = s; return v; }
  if (p->n - p->i >= 4 && strncmp(p->s + p->i, "null", 4) == 0) { p->i += 4; return jnew(J_NULL); }
  if (p->n - p->i >= 4 && strncmp(p->s + p->i, "true", 4) == 0) { p->i += 4; jval *v = jnew(J_BOOL); v->b = 1; return v; }
  if (p->n - p->i >= 5 && strncmp(p->s + p->i, "false", 5) == 0) { p->i += 5; return jnew(J_BOOL); }
  if (c == '-' || isdigit((unsigned char)c)) {
    size_t start = p->i;
    if (c == '-') p->i++;
    while (p->i < p->n && strchr("0123456789.eE+-", p->s[p->i])) p->i++;
    char num[64];
    size_t len = p->i - start;
    if (len == 0 || len >= sizeof num) return NULL;
    memcpy(num, p->s + start, len);
    num[len] = 0;
    char *end;
    strtod(num, &end);
    if (*end) return NULL;
    jval *v = jnew(J_NUM);
    v->num = strchr(num, '.') || strchr(num, 'e') || strchr(num, 'E') ? LLONG_MIN : strtoll(num, NULL, 10);
    return v;
  }
  return NULL;
}

static jval *jparse(const char *s, size_t n) {
  if (memchr(s, 0, n)) return NULL;
  jp p = { s, 0, n, 0 };
  jval *v = jvalue(&p);
  if (!v) return NULL;
  jws(&p);
  return p.i == n ? v : NULL;
}

static jval *jget(jval *obj, const char *key) {
  for (int i = 0; i < obj->n; i++) if (strcmp(obj->keys[i], key) == 0) return obj->items[i];
  return NULL;
}

/* ---------- argument grammar ---------- */

static int match_chars(const char *s, const char *allowed, size_t min, size_t max) {
  size_t n = strlen(s);
  if (n < min || n > max) return 0;
  for (size_t i = 0; i < n; i++) if (!strchr(allowed, s[i])) return 0;
  return 1;
}

static int is_uuid(const char *s) {
  if (strlen(s) != 36) return 0;
  for (int i = 0; i < 36; i++) {
    if (i == 8 || i == 13 || i == 18 || i == 23) { if (s[i] != '-') return 0; }
    else if (!isxdigit((unsigned char)s[i])) return 0;
  }
  return 1;
}
static int one_of(const char *s, const char *const *list) {
  for (int i = 0; list[i]; i++) if (strcmp(s, list[i]) == 0) return 1;
  return 0;
}
static int is_model(const char *s) { return s[0] != '-' && match_chars(s, ALNUM "._:-[]", 1, 64); }
static int is_tool_list(const char *s) { return s[0] != '-' && match_chars(s, ALNUM "_*,.:()/ -", 0, 4096); }

/* True when the comma-separated list has `name` as a whole entry. */
static int list_has(const char *list, const char *name) {
  size_t k = strlen(name);
  for (const char *p = list; *p; ) {
    const char *e = strchr(p, ',');
    size_t len = e ? (size_t)(e - p) : strlen(p);
    if (len == k && strncmp(p, name, k) == 0) return 1;
    if (!e) break;
    p = e + 1;
  }
  return 0;
}

/* A chat player may be offered only the read-only tools, plus the web tools when web is on. */
static int tools_allowed(const char *list, int web) {
  static const char *const base[] = { "Read", "Glob", "Grep", NULL };
  static const char *const webtools[] = { "WebSearch", "WebFetch", NULL };
  char item[128];
  for (const char *p = list; *p; ) {
    const char *e = strchr(p, ',');
    size_t len = e ? (size_t)(e - p) : strlen(p);
    if (len == 0 || len >= sizeof item) return 0;
    memcpy(item, p, len);
    item[len] = 0;
    if (!one_of(item, base) && !(web && one_of(item, webtools))) return 0;
    if (!e) break;
    p = e + 1;
  }
  return 1;
}

/* --settings has exactly the shape spar sends: permissions.deny (strings), hooks off, no plugins. */
static int settings_ok(const char *s) {
  size_t n = strlen(s);
  if (n == 0 || n > MAX_ARG_LEN) return 0;
  jval *v = jparse(s, n);
  if (!v || v->type != J_OBJ || v->n != 3) return 0;
  jval *perm = jget(v, "permissions"), *hooks = jget(v, "disableAllHooks"), *plugins = jget(v, "enabledPlugins");
  if (!perm || perm->type != J_OBJ || perm->n != 1) return 0;
  if (!hooks || hooks->type != J_BOOL || !hooks->b) return 0;
  if (!plugins || plugins->type != J_OBJ || plugins->n != 0) return 0;
  jval *deny = jget(perm, "deny");
  if (!deny || deny->type != J_ARR) return 0;
  for (int i = 0; i < deny->n; i++) if (deny->items[i]->type != J_STR) return 0;
  return 1;
}
/* A path value must name a file directly inside dir (no slash after it, no dot names). */
static int is_file_in(const char *value, const char *dir) {
  size_t d = strlen(dir);
  if (strncmp(value, dir, d) != 0 || value[d] != '/') return 0;
  const char *name = value + d + 1;
  return match_chars(name, ALNUM "._-", 1, 128) && name[0] != '.';
}

static const char *const EFFORTS[] = { "low", "medium", "high", "xhigh", "max", "minimal", NULL };

typedef struct { const char *in, *out; int web; } run_paths;

/* Claude chat: every argument is a known flag, and every value belongs to its flag. No positionals. */
static const char *check_claude(char **a, int n, const run_paths *rp) {
  static const char *const solo[] = { "-p", "--verbose", "--include-partial-messages", "--strict-mcp-config",
    "--disable-slash-commands", NULL };
  static const char *const formats[] = { "stream-json", "text", "json", NULL };
  static const char *const modes[] = { "dontAsk", "default", "plan", NULL };
  static const char *const prompts[] = { "none", NULL };
  int tools = 0, denied = 0, settings = 0;
  for (int i = 0; i < n; i++) {
    const char *f = a[i];
    if (one_of(f, solo)) continue;
    if (i + 1 >= n) return "a flag is missing its value";
    const char *v = a[++i];
    int ok;
    if (!strcmp(f, "--output-format") || !strcmp(f, "--input-format")) ok = one_of(v, formats);
    else if (!strcmp(f, "--permission-prompts")) ok = one_of(v, prompts);
    else if (!strcmp(f, "--permission-mode")) ok = one_of(v, modes);
    else if (!strcmp(f, "--resume")) ok = is_uuid(v);
    else if (!strcmp(f, "--model")) ok = is_model(v);
    else if (!strcmp(f, "--effort")) ok = one_of(v, EFFORTS);
    else if (!strcmp(f, "--system-prompt")) ok = strlen(v) <= MAX_ARG_LEN;
    else if (!strcmp(f, "--settings")) { ok = settings_ok(v); settings++; }
    else if (!strcmp(f, "--setting-sources")) ok = v[0] == 0;
    else if (!strcmp(f, "--tools") || !strcmp(f, "--allowedTools")) {
      ok = tools_allowed(v, rp->web);
      if (!strcmp(f, "--tools")) tools++;
    } else if (!strcmp(f, "--disallowedTools")) {
      ok = is_tool_list(v) && list_has(v, "Bash") && list_has(v, "Edit") && list_has(v, "Write");
      if (ok && !rp->web) ok = list_has(v, "WebSearch") && list_has(v, "WebFetch");
      denied++;
    } else return "unknown Claude flag";
    if (!ok) return "a Claude flag has a value outside its allowed form";
  }
  /* Each of these must be given exactly once: without them Claude falls back to its own defaults. */
  if (tools != 1 || denied != 1 || settings != 1) return "Claude needs exactly one --tools, --disallowedTools and --settings";
  return NULL;
}

static int codex_config_ok(const char *kv, const run_paths *rp) {
  const char *eq = strchr(kv, '=');
  if (!eq) return 0;
  char key[96];
  size_t k = (size_t)(eq - kv);
  if (k == 0 || k >= sizeof key) return 0;
  memcpy(key, kv, k);
  key[k] = 0;
  const char *v = eq + 1;
  if (!strcmp(key, "cli_auth_credentials_store")) return !strcmp(v, "file");
  if (!strcmp(key, "approval_policy")) return !strcmp(v, "never");
  if (!strcmp(key, "sandbox_mode")) return !strcmp(v, "read-only");
  if (!strcmp(key, "web_search")) {
    if (!strcmp(v, "disabled") || !strcmp(v, "\"disabled\"")) return 1;
    return rp->web && (!strcmp(v, "live") || !strcmp(v, "\"live\""));
  }
  if (!strcmp(key, "skills.include_instructions")) return !strcmp(v, "false");
  if (!strcmp(key, "project_doc_max_bytes")) return !strcmp(v, "0");
  if (!strcmp(key, "mcp_servers")) return !strcmp(v, "{}");
  if (!strcmp(key, "model_reasoning_effort")) return one_of(v, EFFORTS);
  if (!strcmp(key, "model_instructions_file")) {
    size_t n = strlen(v);
    if (n < 2 || (v[0] != '\'' && v[0] != '"') || v[n - 1] != v[0]) return 0;
    char inner[PATH_MAX];
    if (n - 2 >= sizeof inner) return 0;
    memcpy(inner, v + 1, n - 2);
    inner[n - 2] = 0;
    return is_file_in(inner, rp->in);
  }
  if (!strncmp(key, "features.", 9)) return match_chars(key + 9, "abcdefghijklmnopqrstuvwxyz_", 1, 64) && !strcmp(v, "false");
  return 0;
}

/* Codex chat: options, then exec, optionally resume <session>, then "-" for the prompt on stdin. */
static const char *check_codex(char **a, int n, const run_paths *rp) {
  static const char *const solo[] = { "--json", "--skip-git-repo-check", "--ignore-user-config", "--ephemeral",
    "--strict-config", "--ignore-rules", NULL };
  int exec_at = -1, resume = 0, session = 0;
  if (n == 0 || strcmp(a[n - 1], "-") != 0) return "the Codex prompt must come last, on stdin";
  for (int i = 0; i < n - 1; i++) {
    const char *f = a[i];
    if (!strcmp(f, "exec")) { if (exec_at >= 0) return "exec appears twice"; exec_at = i; continue; }
    if (!strcmp(f, "resume")) { if (exec_at != i - 1) return "resume must follow exec"; resume = 1; continue; }
    if (resume && !session && is_uuid(f)) { session = 1; continue; }
    if (one_of(f, solo)) continue;
    if (!strcmp(f, "--search")) { if (!rp->web) return "web search is off for this run"; continue; }
    if (i + 1 >= n - 1) return "a flag is missing its value";
    const char *v = a[++i];
    int ok;
    if (!strcmp(f, "-c")) ok = codex_config_ok(v, rp);
    else if (!strcmp(f, "--disable")) ok = match_chars(v, "abcdefghijklmnopqrstuvwxyz_", 1, 64);
    else if (!strcmp(f, "--enable")) ok = !strcmp(v, "image_generation");
    else if (!strcmp(f, "-s") || !strcmp(f, "--sandbox")) ok = !strcmp(v, "read-only");
    else if (!strcmp(f, "-m")) ok = is_model(v);
    else if (!strcmp(f, "-o")) ok = is_file_in(v, rp->out);
    else if (!strcmp(f, "--image")) ok = is_file_in(v, rp->in);
    else return "unknown Codex flag";
    if (!ok) return "a Codex flag has a value outside its allowed form";
  }
  if (exec_at < 0) return "exec is missing";
  if (resume && !session) return "resume needs a session id";
  return NULL;
}

/* ---------- processes ---------- */

#ifdef SPAR_TEST
static char g_test_root_real[PATH_MAX];
#endif

static int mine(pid_t pid) {
  struct proc_bsdinfo info;
  if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof info) != (int)sizeof info) return 0;
  if (info.pbi_status == SZOMB) return 0;
  if (info.pbi_uid != g_uid && info.pbi_ruid != g_uid) return 0;
#ifdef SPAR_TEST
  char exe[PROC_PIDPATHINFO_MAXSIZE];
  if (proc_pidpath(pid, exe, sizeof exe) <= 0) return 0;
  if (!g_test_root_real[0] && !realpath(test_env("SPAR_TEST_ROOT"), g_test_root_real)) return 0;
  size_t r = strlen(g_test_root_real);
  if (strncmp(exe, g_test_root_real, r) != 0 || exe[r] != '/') return 0;
#endif
  return 1;
}

/* Lists this uid's live processes other than this one, by effective and by real uid. With `kill_now`,
 * each one is sent SIGKILL the moment it is found. Returns the count, or -1 when the listing failed or
 * may be incomplete (a full buffer counts as failure, never as "nothing left"). */
static int sweep(int kill_now) {
  static pid_t all[MAX_PIDS];
  int found = 0;
  const uint32_t kinds[2] = { PROC_UID_ONLY, PROC_RUID_ONLY };
  for (int k = 0; k < 2; k++) {
    int bytes = proc_listpids(kinds[k], (uint32_t)g_uid, all, sizeof all);
    if (bytes <= 0 || bytes >= (int)sizeof all) return -1;
    int count = bytes / (int)sizeof(pid_t);
    for (int i = 0; i < count; i++) {
      pid_t p = all[i];
      if (p <= 1 || p == getpid() || !mine(p)) continue;
      found++;
      if (kill_now) { kill(p, SIGKILL); kill(p, SIGCONT); }
    }
  }
  return found;
}

static void reap(void) { while (waitpid(-1, NULL, WNOHANG) > 0) { } }

/* Signals every process this uid may signal, except this one. libc's kill(-1) on macOS is the POSIX form,
 * which signals the caller too, so a SIGKILL would end the launcher in the middle of its own stop. The
 * kernel's entry point with posix 0 leaves the caller out, as Linux and the BSDs do. */
extern int __kill(int pid, int signum, int posix);
static void signal_others(int sig) { __kill(-1, sig, 0); }

/* Stops every other process of this uid. Production: the launcher runs unsandboxed as the pool uid, so
 * signal_others reaches all of that uid's processes at once (not this one, and nothing of any other uid).
 * The per-pid sweep is the backstop if that call ever does nothing: then the stop only gets slower.
 * Test builds run as the developer's own uid, so there each match is killed as soon as it is listed.
 * Done only after three listings in a row, 20 ms apart, find nothing: a process that forks and exits
 * can be missed by one listing but not by three. Gives up after 10 seconds. Returns 0 when none are left. */
static int kill_all(void) {
  int empty = 0;
  for (int ms = 0; ms < 10000; ms += 20) {
#ifndef SPAR_TEST
    signal_others(SIGKILL);
#endif
    reap();
    int n = sweep(1);
    if (n < 0) return 1;
    empty = n == 0 ? empty + 1 : 0;
    if (empty >= 3) return 0;
    usleep(20000);
  }
  return 1;
}

/* ---------- files ---------- */

static void remove_tree_at(int parent, const char *name) {
  struct stat st;
  if (fstatat(parent, name, &st, AT_SYMLINK_NOFOLLOW) != 0) return;
  if (S_ISDIR(st.st_mode)) {
    int fd = openat(parent, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    if (fd < 0) { fchmodat(parent, name, 0700, AT_SYMLINK_NOFOLLOW); fd = openat(parent, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW); }
    if (fd >= 0) {
      fchflags(fd, 0);
      fchmod(fd, 0700);
      int inner = dup(fd);
      DIR *d = inner >= 0 ? fdopendir(inner) : NULL;
      if (d) {
        struct dirent *e;
        while ((e = readdir(d))) if (strcmp(e->d_name, ".") && strcmp(e->d_name, "..")) remove_tree_at(fd, e->d_name);
        closedir(d);
      }
      close(fd);
    }
    if (unlinkat(parent, name, AT_REMOVEDIR) != 0) die(5, "cannot remove an old folder");
  } else {
    if (S_ISREG(st.st_mode) && st.st_flags) {
      int fd = openat(parent, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
      if (fd >= 0) { fchflags(fd, 0); close(fd); }
    }
    if (unlinkat(parent, name, 0) != 0) die(5, "cannot remove an old file");
  }
}

static void empty_dir(int fd) {
  int dup_fd = dup(fd);
  DIR *d = fdopendir(dup_fd);
  if (!d) die(5, "cannot read a folder");
  rewinddir(d);
  struct dirent *e;
  while ((e = readdir(d))) if (strcmp(e->d_name, ".") && strcmp(e->d_name, "..")) remove_tree_at(fd, e->d_name);
  closedir(d);
}

static void copy_tree(int from, int to) {
  int dup_fd = dup(from);
  DIR *d = fdopendir(dup_fd);
  if (!d) die(5, "cannot read the home template");
  rewinddir(d);
  struct dirent *e;
  while ((e = readdir(d))) {
    if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..")) continue;
    struct stat st;
    if (fstatat(from, e->d_name, &st, AT_SYMLINK_NOFOLLOW) != 0) die(5, "cannot read the home template");
    if (S_ISDIR(st.st_mode)) {
      if (mkdirat(to, e->d_name, 0700) != 0) die(5, "cannot fill the home");
      int a = openat(from, e->d_name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
      int b = openat(to, e->d_name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
      if (a < 0 || b < 0) die(5, "cannot fill the home");
      copy_tree(a, b);
      close(a);
      close(b);
    } else if (S_ISREG(st.st_mode)) {
      int a = openat(from, e->d_name, O_RDONLY | O_NOFOLLOW);
      int b = openat(to, e->d_name, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600);
      if (a < 0 || b < 0) die(5, "cannot fill the home");
      char buf[65536];
      ssize_t r;
      while ((r = read(a, buf, sizeof buf)) > 0) if (write(b, buf, (size_t)r) != r) die(5, "cannot fill the home");
      close(a);
      close(b);
    } else die(5, "the home template holds something that is not a file or folder");
  }
  closedir(d);
}

static int reset_home(char *home, size_t n) {
  path_join(home, n, g_home_root, g_user);
  int root = open_chain(g_home_root, (uid_t)-1, 0);
  int fd = openat(root, g_user, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  if (fd < 0) die(5, "the player home is missing");
  struct stat st;
  if (fstat(fd, &st) != 0 || st.st_uid != g_uid) die(5, "the player home has the wrong owner");
  fchflags(fd, 0);
  if (fchmod(fd, 0700) != 0) die(5, "cannot reset the player home");
  acl_t empty = acl_init(0);
  if (empty) { acl_set_fd_np(fd, empty, ACL_TYPE_EXTENDED); acl_free(empty); }
  empty_dir(fd);
  char tpl[PATH_MAX];
  path_join(tpl, sizeof tpl, g_root, "home-template");
  int troot = open_chain(tpl, (uid_t)-1, 0);
  int tfd = openat(troot, g_provider, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  if (tfd >= 0) { copy_tree(tfd, fd); close(tfd); }
  close(troot);
  close(root);
  return fd;
}

static char *read_all_fd(int fd, size_t cap, size_t *len) {
  char *buf = malloc(cap + 1);
  if (!buf) die(4, "out of memory");
  size_t n = 0;
  ssize_t r;
  while ((r = read(fd, buf + n, cap + 1 - n)) > 0) { n += (size_t)r; if (n > cap) break; }
  if (r < 0) die(4, "read failed");
  if (n > cap) { free(buf); return NULL; }
  buf[n] = 0;
  *len = n;
  return buf;
}

static int open_regular_at(int dirfd, const char *name, uid_t want) {
  int fd = openat(dirfd, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  if (fd < 0) return -1;
  struct stat st;
  if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode) || st.st_nlink != 1 || (want != (uid_t)-1 && st.st_uid != want)) {
    close(fd);
    return -1;
  }
  fcntl(fd, F_SETFL, 0);
  return fd;
}

static long long disk_use(int fd) {
  long long total = 0;
  int dup_fd = dup(fd);
  DIR *d = fdopendir(dup_fd);
  if (!d) return OUT_DISK_CAP;
  rewinddir(d);
  struct dirent *e;
  while ((e = readdir(d))) {
    if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..")) continue;
    struct stat st;
    if (fstatat(fd, e->d_name, &st, AT_SYMLINK_NOFOLLOW) != 0) continue;
    total += S_ISREG(st.st_mode) ? (long long)st.st_size : (long long)st.st_blocks * 512;
    if (S_ISDIR(st.st_mode)) {
      int sub = openat(fd, e->d_name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
      if (sub >= 0) { total += disk_use(sub); close(sub); }
    }
  }
  closedir(d);
  return total;
}

/* ---------- modes ---------- */

static void close_extra_fds(void) {
  int max = getdtablesize();
  for (int fd = 3; fd < max; fd++) close(fd);
}

static int run_dir_fd(const char *leaf, char *path, size_t n) {
  char runs[PATH_MAX];
  path_join(runs, sizeof runs, g_root, "runs");
  char mine_dir[PATH_MAX];
  path_join(mine_dir, sizeof mine_dir, runs, g_user);
  int base = open_chain(mine_dir, (uid_t)-1, 0);
  expect_dir(base, "the run folder", uid_of("root"), gid_of("wheel"), 0755);
  path_join(path, n, mine_dir, leaf);
  int fd = openat(base, leaf, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  if (fd < 0) die(3, "the %s folder is missing", leaf);
  close(base);
  return fd;
}

static int mode_stop(void) {
  if (kill_all()) die(6, "some player processes could not be stopped");
  return 0;
}

static int mode_clean(void) {
  char out[PATH_MAX];
  int fd = run_dir_fd("out", out, sizeof out);
  expect_dir(fd, "out", g_uid, gid_of("spar-owner"), 02770);
  empty_dir(fd);
  close(fd);
  return 0;
}

static int mode_selftest(void) {
  /* Hostile shapes a player could take: a fork loop that ignores SIGTERM and leaves its session, and a
   * chain that forks and exits. Every process is capped in number and ends itself after 30 s, so even a
   * failed stop cannot leave them running. */
  pid_t child = fork();
  if (child < 0) die(6, "selftest could not fork");
  if (child == 0) {
    rlim_t cap = 64;
#ifdef SPAR_TEST
    /* The test runs as the developer's own uid, which already has many processes. */
    if (getenv("SPAR_TEST_NPROC")) cap = (rlim_t)atoll(getenv("SPAR_TEST_NPROC"));
#endif
    struct rlimit np = { cap, cap };
    if (setrlimit(RLIMIT_NPROC, &np) != 0) _exit(6);
    time_t until = time(NULL) + 30;
    setsid();
    signal(SIGTERM, SIG_IGN);
    pid_t g = fork();
    if (g < 0) _exit(6);
    if (g == 0) {
      setsid();
      signal(SIGTERM, SIG_IGN);
      for (;;) {
        if (time(NULL) > until) _exit(0);
        pid_t f = fork();
        if (f == 0) { alarm(30); for (;;) pause(); }
        usleep(20000);
      }
    }
#ifndef SPAR_TEST
    /* Only kill(-1) as the pool user stops this chain for sure, so the test build leaves it out. */
    pid_t c = fork();
    if (c < 0) _exit(6);
    if (c == 0) {
      setsid();
      for (;;) { if (time(NULL) > until) _exit(0); pid_t f = fork(); if (f != 0) _exit(0); }
    }
#endif
    _exit(0);
  }
  int status = 0;
  /* The hostile processes must really have started, or a clean stop proves nothing. */
  if (waitpid(child, &status, 0) != child || !WIFEXITED(status) || WEXITSTATUS(status) != 0) {
    kill_all();
    die(6, "selftest: could not start its test processes");
  }
  usleep(200000);
  if (kill_all()) die(6, "selftest: processes survived the stop");
  printf("selftest passed\n");
  return 0;
}

static int valid_account(const char *a) { return a && match_chars(a, "abcdefghijklmnopqrstuvwxyz0123456789-", 1, 64); }
static void cred_name(char *out, size_t n, const char *provider, const char *account) {
  const char *base = !strcmp(provider, "claude") ? "token" : "auth.json";
  if (account) snprintf(out, n, "%s-%s", base, account);
  else snprintf(out, n, "%s", base);
}

static int mode_signin(const char *provider, const char *account) {
  if (strcmp(g_provider, "keys") != 0) die(2, "signin runs only as _sparkeys");
  if (strcmp(provider, "claude") != 0 && strcmp(provider, "codex") != 0) die(2, "signin needs claude or codex");
  if (account && !valid_account(account)) die(2, "account names use lowercase letters, digits and dashes");
  if (isatty(0)) die(2, "pipe the sign-in on stdin");
  size_t len = 0;
  char *secret = read_all_fd(0, MAX_SECRET, &len);
  if (!secret) die(2, "the sign-in is too large");
  while (len && strchr(" \t\r\n", secret[len - 1])) secret[--len] = 0;
  if (!strcmp(provider, "claude")) {
    if (!match_chars(secret, ALNUM "._-", 20, 4096)) die(2, "that does not look like a Claude setup token");
  } else {
    jval *v = jparse(secret, len);
    if (!v || v->type != J_OBJ || !jget(v, "tokens") || jget(v, "tokens")->type != J_OBJ)
      die(2, "that does not look like a Codex auth.json");
  }
  char creds[PATH_MAX], dir[PATH_MAX];
  path_join(creds, sizeof creds, g_root, "creds");
  path_join(dir, sizeof dir, creds, provider);
  close(open_chain(creds, (uid_t)-1, 0));
  int fd = open_chain(dir, g_uid, 0);
  char group[32];
  snprintf(group, sizeof group, "_spar%s", provider);
  expect_dir(fd, "the credential folder", g_uid, gid_of(group), 0750);
  char name[96];
  cred_name(name, sizeof name, provider, account);
  char tmp[64];
  snprintf(tmp, sizeof tmp, ".new-%d", (int)getpid());
  int out = openat(fd, tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0640);
  if (out < 0) die(5, "cannot write the credential");
  if (fchmod(out, 0640) != 0 || write(out, secret, len) != (ssize_t)len || fsync(out) != 0) die(5, "cannot write the credential");
  close(out);
  if (renameat(fd, tmp, fd, name) != 0) die(5, "cannot store the credential");
  memset(secret, 0, len);
  if (account) printf("stored the %s@%s sign-in for confined players\n", provider, account);
  else printf("stored the %s sign-in for confined players\n", provider);
  return 0;
}

static int valid_run_id(const char *id) {
  return strlen(id) == 32 && match_chars(id, "0123456789abcdef", 32, 32);
}

static void add_env(char **env, int *n, const char *key, const char *value) {
  size_t len = strlen(key) + strlen(value) + 2;
  char *s = malloc(len);
  if (!s) die(4, "out of memory");
  snprintf(s, len, "%s=%s", key, value);
  env[(*n)++] = s;
}

static void add_param(char **argv, int *n, const char *key, const char *value) {
  argv[(*n)++] = "-D";
  size_t len = strlen(key) + strlen(value) + 2;
  char *s = malloc(len);
  if (!s) die(4, "out of memory");
  snprintf(s, len, "%s=%s", key, value);
  argv[(*n)++] = s;
}

/* Every folder above path (not "/") gets a metadata-only grant, so the CLI can resolve its own paths.
 * Each folder is granted once; unused slots are filled with "/" by the caller. */
#define ANCESTOR_SLOTS 48
static char g_anc_seen[ANCESTOR_SLOTS][PATH_MAX];
static void add_ancestors(char **argv, int *n, int *slot, const char *path) {
  char p[PATH_MAX];
  snprintf(p, sizeof p, "%s", path);
  for (char *cut = strrchr(p, '/'); cut && cut != p; cut = strrchr(p, '/')) {
    *cut = 0;
    int seen = 0;
    for (int i = 0; i < *slot; i++) if (!strcmp(g_anc_seen[i], p)) seen = 1;
    if (seen) continue;
    if (*slot >= ANCESTOR_SLOTS) die(3, "too many folders above a run path");
    snprintf(g_anc_seen[*slot], PATH_MAX, "%s", p);
    char key[16];
    snprintf(key, sizeof key, "ANC%d", (*slot)++);
    add_param(argv, n, key, p);
  }
}

static int mode_run(const char *id) {
  if (!valid_run_id(id)) die(2, "bad run id");
  if (isatty(0) || isatty(1) || isatty(2)) die(2, "refusing a terminal; spar starts players on pipes");
  umask(027);
  check_invariants();

  /* Clean slate before anything of this run exists. */
  if (kill_all()) die(6, "an earlier player process could not be stopped");

  char in_dir[PATH_MAX], out_dir[PATH_MAX], in_run[PATH_MAX], out_run[PATH_MAX], home[PATH_MAX];
  int in_fd = run_dir_fd("in", in_dir, sizeof in_dir);
  int out_fd = run_dir_fd("out", out_dir, sizeof out_dir);
  expect_dir(in_fd, "in", uid_of(SPAR_OWNER), gid_of(g_user), 0750);
  expect_dir(out_fd, "out", g_uid, gid_of("spar-owner"), 02770);
  long long cap = OUT_DISK_CAP;
#ifdef SPAR_TEST
  if (getenv("SPAR_TEST_DISK_CAP")) cap = atoll(getenv("SPAR_TEST_DISK_CAP"));
#endif
  if (disk_use(out_fd) > cap) die(5, "old run output is too large; spar runs clean first");
  path_join(in_run, sizeof in_run, in_dir, id);
  path_join(out_run, sizeof out_run, out_dir, id);
  int run_in = openat(in_fd, id, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  if (run_in < 0) die(3, "the run's input folder is missing");
  expect_dir(run_in, "the run's input folder", uid_of(SPAR_OWNER), gid_of(g_user), 0750);

  int json_fd = open_regular_at(run_in, "run.json", uid_of(SPAR_OWNER));
  if (json_fd < 0) die(3, "run.json is missing or not a plain file");
  size_t json_len = 0;
  char *json_text = read_all_fd(json_fd, MAX_RUN_JSON, &json_len);
  close(json_fd);
  if (!json_text) die(3, "run.json is too large");
  jval *run = jparse(json_text, json_len);
  if (!run || run->type != J_OBJ) die(3, "run.json is not a JSON object");
  static const char *const keys[] = { "provider", "account", "cli", "script", "port", "web", "args", NULL };
  for (int i = 0; i < run->n; i++) if (!one_of(run->keys[i], keys)) die(3, "run.json has an unknown key");
  jval *provider = jget(run, "provider"), *cli = jget(run, "cli"), *script = jget(run, "script");
  jval *port = jget(run, "port"), *web = jget(run, "web"), *args = jget(run, "args");
  if (!provider || provider->type != J_STR || strcmp(provider->str, g_provider) != 0) die(3, "run.json names another provider");
  if (!cli || cli->type != J_STR) die(3, "run.json needs cli");
  jval *account = jget(run, "account");
  if (account && (account->type != J_STR || !valid_account(account->str))) die(3, "account must be a spar account name");
  const char *acct = account ? account->str : NULL;
  char cred_file[96];
  cred_name(cred_file, sizeof cred_file, g_provider, acct);
  if (script && script->type != J_STR) die(3, "script must be text");
  if (!port || port->type != J_NUM || port->num < 1024 || port->num > 65535) die(3, "port must be 1024 to 65535");
  if (!web || web->type != J_BOOL) die(3, "web must be true or false");
  if (!args || args->type != J_ARR || args->n > MAX_ARGS) die(3, "args must be a list");
  char *argv_in[MAX_ARGS];
  for (int i = 0; i < args->n; i++) {
    if (args->items[i]->type != J_STR || strlen(args->items[i]->str) > MAX_ARG_LEN) die(3, "args must be text");
    argv_in[i] = args->items[i]->str;
  }
  run_paths rp = { in_run, out_run, web->b };
  const char *bad = !strcmp(g_provider, "claude") ? check_claude(argv_in, args->n, &rp) : check_codex(argv_in, args->n, &rp);
  if (bad) die(3, "refused arguments: %s", bad);

  /* The CLI: a relative path inside cli/<provider>/, every component walked without symlinks. */
  char cli_root[PATH_MAX], cli_dir[PATH_MAX], cli_path[PATH_MAX], script_path[PATH_MAX] = "";
  path_join(cli_root, sizeof cli_root, g_root, "cli");
  path_join(cli_dir, sizeof cli_dir, cli_root, g_provider);
  const char *rels[2] = { cli->str, script ? script->str : NULL };
  char *outs[2] = { cli_path, script_path };
  for (int k = 0; k < 2 && rels[k]; k++) {
    const char *rel = rels[k];
    if (!match_chars(rel, ALNUM "._-/+@ ", 1, 512) || rel[0] == '/' || strstr(rel, "//") || strstr(rel, "/.") || rel[0] == '.')
      die(3, "the CLI path is not a plain path inside the CLI folder");
    char full[PATH_MAX];
    path_join(full, sizeof full, cli_dir, rel);
    char parent[PATH_MAX];
    snprintf(parent, sizeof parent, "%s", full);
    char *slash = strrchr(parent, '/');
    *slash = 0;
    int pfd = open_chain(parent, uid_of(SPAR_OWNER), 0);
    int f = open_regular_at(pfd, slash + 1, (uid_t)-1);
    if (f < 0) die(3, "the CLI file is missing, linked or not a plain file");
    struct stat st;
    fstat(f, &st);
    if ((st.st_mode & (S_IWGRP | S_IWOTH)) || (!is_root_uid(st.st_uid) && st.st_uid != uid_of(SPAR_OWNER)))
      die(3, "the CLI file can be changed by others");
    close(f);
    close(pfd);
    snprintf(outs[k], PATH_MAX, "%s", full);
  }

  int prompt_fd = open_regular_at(run_in, "prompt", uid_of(SPAR_OWNER));
  if (prompt_fd < 0) die(3, "the prompt is missing or not a plain file");

  int home_fd = reset_home(home, sizeof home);

  /* Credentials: read here, never taken from run.json. */
  char creds[PATH_MAX];
  path_join(creds, sizeof creds, g_root, "creds");
  char cred_dir[PATH_MAX];
  path_join(cred_dir, sizeof cred_dir, creds, g_provider);
  int cfd = open_chain(cred_dir, uid_of("_sparkeys"), 0);
  char *token = NULL;
  char codex_home[PATH_MAX] = "";
  if (!strcmp(g_provider, "claude")) {
    int t = open_regular_at(cfd, cred_file, uid_of("_sparkeys"));
    if (t < 0) die(7, "no Claude sign-in for this account; run spar players confine-signin claude%s%s", acct ? "@" : "", acct ? acct : "");
    size_t tl;
    token = read_all_fd(t, 4096, &tl);
    close(t);
    if (!token) die(7, "the stored Claude sign-in is not valid");
    while (tl && strchr(" \t\r\n", token[tl - 1])) token[--tl] = 0;
    if (!match_chars(token, ALNUM "._-", 20, 4096)) die(7, "the stored Claude sign-in is not valid");
  } else {
    int t = open_regular_at(cfd, cred_file, uid_of("_sparkeys"));
    if (t < 0) die(7, "no Codex sign-in for this account; run spar players confine-signin codex%s%s", acct ? "@" : "", acct ? acct : "");
    size_t al;
    char *auth = read_all_fd(t, MAX_SECRET, &al);
    close(t);
    if (!auth) die(7, "the stored Codex sign-in is not valid");
    if (mkdirat(home_fd, ".codex", 0700) != 0) die(5, "cannot make the Codex home");
    int ch = openat(home_fd, ".codex", O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    int a = openat(ch, "auth.json", O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600);
    if (ch < 0 || a < 0 || write(a, auth, al) != (ssize_t)al) die(5, "cannot place the Codex sign-in");
    close(a);
    close(ch);
    memset(auth, 0, al);
    path_join(codex_home, sizeof codex_home, home, ".codex");
  }
  close(cfd);

  /* The run's output folder: new, readable by spar-owner (inherited group), never reused. */
  if (mkdirat(out_fd, id, 0750) != 0) die(5, "the run's output folder already exists");
  int run_out = openat(out_fd, id, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  if (run_out < 0 || mkdirat(run_out, "scratch", 0750) != 0 || mkdirat(run_out, "tmp", 0700) != 0)
    die(5, "cannot make the run's output folder");
  char scratch[PATH_MAX], tmpdir[PATH_MAX];
  path_join(scratch, sizeof scratch, out_run, "scratch");
  path_join(tmpdir, sizeof tmpdir, out_run, "tmp");
  close(run_out);
  close(in_fd);
  close(out_fd);
  close(run_in);
  close(home_fd);

  /* Environment from nothing. */
  char *env[32];
  int en = 0;
  char url[64], cfg[PATH_MAX];
  snprintf(url, sizeof url, "http://127.0.0.1:%lld", port->num);
  path_join(cfg, sizeof cfg, home, ".config");
  add_env(env, &en, "HOME", home);
  add_env(env, &en, "TMPDIR", tmpdir);
  add_env(env, &en, "XDG_CONFIG_HOME", cfg);
  add_env(env, &en, "PATH", TOOLS_PATH);
  add_env(env, &en, "LANG", "en_US.UTF-8");
  add_env(env, &en, "GIT_CONFIG_NOSYSTEM", "1");
  add_env(env, &en, "GIT_CONFIG_GLOBAL", "/dev/null");
  add_env(env, &en, "GIT_CONFIG_COUNT", "1");
  add_env(env, &en, "GIT_CONFIG_KEY_0", "credential.helper");
  add_env(env, &en, "GIT_CONFIG_VALUE_0", "");
  add_env(env, &en, "GIT_TERMINAL_PROMPT", "0");
  add_env(env, &en, "GIT_ASKPASS", "/usr/bin/false");
  add_env(env, &en, "HTTPS_PROXY", url);
  add_env(env, &en, "HTTP_PROXY", url);
  if (token) add_env(env, &en, "CLAUDE_CODE_OAUTH_TOKEN", token);
  if (codex_home[0]) add_env(env, &en, "CODEX_HOME", codex_home);
  env[en] = NULL;

  /* sandbox-exec with the fixed root-owned profile; paths go in only as parameters. */
  static char *argv[MAX_ARGS + 160];
  int an = 0, slot = 0;
  char profile[PATH_MAX], owner_home[PATH_MAX], port_text[16];
  path_join(profile, sizeof profile, g_root, "profiles/player.sb");
#ifdef SPAR_TEST
  snprintf(owner_home, sizeof owner_home, "%s", test_env("SPAR_TEST_OWNER_HOME"));
#else
  snprintf(owner_home, sizeof owner_home, "%s", getpwnam(SPAR_OWNER)->pw_dir);
#endif
  snprintf(port_text, sizeof port_text, "%lld", port->num);
  argv[an++] = "sandbox-exec";
  argv[an++] = "-f";
  argv[an++] = profile;
  add_param(argv, &an, "ROOT", g_root);
  add_param(argv, &an, "IN", in_run);
  add_param(argv, &an, "OUT", out_run);
  add_param(argv, &an, "HOME", home);
  add_param(argv, &an, "CLI", cli_dir);
  add_param(argv, &an, "OWNER_HOME", owner_home);
  add_param(argv, &an, "PORT", port_text);
  add_ancestors(argv, &an, &slot, in_run);
  add_ancestors(argv, &an, &slot, out_run);
  add_ancestors(argv, &an, &slot, home);
  add_ancestors(argv, &an, &slot, cli_path);
  if (script_path[0]) add_ancestors(argv, &an, &slot, script_path);
  while (slot < ANCESTOR_SLOTS) { char key[16]; snprintf(key, sizeof key, "ANC%d", slot++); add_param(argv, &an, key, "/"); }
  argv[an++] = cli_path;
  if (script_path[0]) argv[an++] = script_path;
  for (int i = 0; i < args->n; i++) argv[an++] = argv_in[i];
  argv[an] = NULL;

  /* This process supervises: it is the only launcher process, so the final kill(-1) spares nothing
   * of this uid but itself. The player gets its own session. */
  pid_t cli_pid = fork();
  if (cli_pid < 0) die(6, "cannot start the player");
  if (cli_pid == 0) {
    if (setsid() < 0) _exit(6);
    rlim_t nproc = NPROC_LIMIT;
#ifdef SPAR_TEST
    /* The test runs as the developer's own uid, which already has many processes. */
    if (getenv("SPAR_TEST_NPROC")) nproc = (rlim_t)atoll(getenv("SPAR_TEST_NPROC"));
#endif
    struct rlimit np = { nproc, nproc }, fs = { FSIZE_LIMIT, FSIZE_LIMIT };
    setrlimit(RLIMIT_NPROC, &np);
    setrlimit(RLIMIT_FSIZE, &fs);
    if (dup2(prompt_fd, 0) < 0) _exit(6);
    close(prompt_fd);
    close_extra_fds();
    if (chdir(scratch) != 0) _exit(6);
    execve(SANDBOX, argv, env);
    _exit(127);
  }
  close(prompt_fd);
  int status = 0, done = 0, code = 0;
  struct pollfd lifeline = { 0, POLLIN, 0 };
  while (!done) {
    pid_t w = waitpid(cli_pid, &status, WNOHANG);
    if (w == cli_pid) {
      done = 1;
      code = WIFEXITED(status) ? WEXITSTATUS(status) : 128 + (WIFSIGNALED(status) ? WTERMSIG(status) : 0);
      break;
    }
    int r = poll(&lifeline, 1, 100);
    if (r > 0) {
      char buf[256];
      ssize_t got = read(0, buf, sizeof buf);
      if (got <= 0) { done = 1; code = 137; }
    } else if (r < 0 && errno != EINTR) { done = 1; code = 137; }
  }
  /* Run over, or spar went away: nothing of this uid outlives it except this supervisor and its parent. */
  if (kill_all()) die(6, "player processes survived the stop; this player user must not be used again");
  reap();
  return code;
}

#ifdef SPAR_TEST
/* Test build only: the signal step of the stop, with SIGURG (ignored by default) instead of SIGKILL. The
 * test runs it in a sandbox that lets it signal only its own child. Prints how many deliveries reached this
 * process and the child; "libc" uses libc's kill(-1) as a control. */
static int urg_pipe[2];
static pid_t g_probe_parent;
static void on_urg(int s) { (void)s; if (write(urg_pipe[1], getpid() == g_probe_parent ? "s" : "c", 1) < 0) { } }
static int mode_killprobe(int libc) {
  /* Only inside a sandbox that denies signals to other processes: the parent must be out of reach. */
  if (!(kill(getppid(), 0) == -1 && errno == EPERM)) die(6, "killprobe: run only in a sandbox that denies other signals");
  if (pipe(urg_pipe) != 0) die(6, "killprobe: pipe");
  g_probe_parent = getpid();
  signal(SIGURG, on_urg);
  pid_t c = fork();
  if (c < 0) die(6, "killprobe: fork");
  if (c == 0) { for (int i = 0; i < 40; i++) usleep(25000); _exit(0); }
  usleep(100000);
  if (libc) kill(-1, SIGURG); else signal_others(SIGURG);
  /* Wait up to 5 s for the child's delivery, then a little longer for a late one back to this process. */
  int self = 0, child = 0; char b;
  struct pollfd pf = { urg_pipe[0], POLLIN, 0 };
  for (int waited = 0; waited < 5000 && !child; waited += 50) {
    while (poll(&pf, 1, 50) > 0 && read(urg_pipe[0], &b, 1) == 1) { if (b == 's') self++; else child++; }
  }
  usleep(100000);
  kill(c, SIGKILL);
  waitpid(c, NULL, 0);
  close(urg_pipe[1]);
  while (read(urg_pipe[0], &b, 1) == 1) { if (b == 's') self++; else child++; }
  printf("self=%d child=%d\n", self, child);
  return 0;
}
#endif

int main(int argc, char **argv) {
  close_extra_fds();
  load_identity();
#ifdef SPAR_TEST
  if (argc == 2 && !strcmp(argv[1], "killprobe")) return mode_killprobe(0);
  if (argc == 2 && !strcmp(argv[1], "killprobe-libc")) return mode_killprobe(1);
#endif
  if (argc == 2 && !strcmp(argv[1], "--version")) { printf("spar-player-launch %s\n", LAUNCHER_VERSION); return 0; }
  if (!strcmp(g_provider, "keys")) {
    if (argc == 3 && !strcmp(argv[1], "signin")) return mode_signin(argv[2], NULL);
    if (argc == 4 && !strcmp(argv[1], "signin")) return mode_signin(argv[2], argv[3]);
    die(2, "as _sparkeys only signin claude or signin codex is allowed");
  }
  if (argc == 3 && !strcmp(argv[1], "run")) return mode_run(argv[2]);
  if (argc == 2 && !strcmp(argv[1], "stop")) { check_groups(); return mode_stop(); }
  if (argc == 2 && !strcmp(argv[1], "clean")) { check_groups(); return mode_clean(); }
  if (argc == 2 && !strcmp(argv[1], "selftest")) { check_groups(); return mode_selftest(); }
  die(2, "usage: run <run-id> | stop | clean | selftest");
  return 2;
}
SPAR_LAUNCHER_C

# The fixed player profile.
install -o root -g wheel -m 644 "$WORK_SB" "$ROOT/profiles/player.sb"

# The launcher, compiled here from the embedded source, root-owned and read-only.
/usr/bin/cc -O2 -Wall -Wextra -DSPAR_OWNER="\"$owner\"" -o "$work/spar-player-launch" "$WORK_C" || die "could not compile the launcher; install Xcode Command Line Tools"
install -o root -g wheel -m 755 "$work/spar-player-launch" "$LAUNCHER"

# The sudoers drop-in, checked before it goes live.
sudoers_text > "$work/sudoers"
visudo -c -f "$work/sudoers" >/dev/null || die "the sudoers drop-in did not pass visudo"
install -d -o root -g wheel -m 755 /etc/sudoers.d
install -o root -g wheel -m 440 "$work/sudoers" "$SUDOERS"
visudo -c >/dev/null || { rm -f "$SUDOERS"; die "sudoers check failed; the drop-in was removed"; }

# Every pool user must stop a player that ignores SIGTERM and escapes its process group.
for u in $POOL; do
  (cd / && sudo -n -u "$u" "$LAUNCHER" selftest </dev/null) >/dev/null || die "selftest failed for $u"
done

echo
echo "spar CT-6c verification"
for u in $POOL $KEYS; do echo "  $(id "$u")"; done
for p in "$LAUNCHER" "$ROOT" "$ROOT/profiles/player.sb" "$ROOT/cli" "$ROOT/creds/claude" "$ROOT/creds/codex" "$HOMES" "$SUDOERS"; do
  echo "  $(stat -f '%Sp %Su:%Sg' "$p") $p"
done
for u in $POOL; do echo "  $(stat -f '%Sp %Su:%Sg' "$ROOT/runs/$u/in") in/$u   $(stat -f '%Sp %Su:%Sg' "$ROOT/runs/$u/out") out/$u"; done
echo "  owner home: $(stat -f '%Sp' "$owner_home")"
echo "  sudo rules for $owner that need no password:"
sudo -l -U "$owner" | grep NOPASSWD | sed 's/^/    /'
echo "  launcher: $("$LAUNCHER" --version 2>/dev/null || echo 'refuses root, as it should')"
echo
say "done. Next, in your own Terminal: spar players confine-signin claude, then spar players confine-signin codex"
/usr/bin/sudo -u "$owner" /usr/bin/sudo -k 2>/dev/null || true
