#!/usr/bin/env bash
# Credential custody bundle (task H02, requirement J6: recover credentials as well as data). The Restic repository holds the data; the
# secrets that make it usable live outside it on purpose. This packs them into ONE encrypted file for storage AWAY from this host and
# from the Restic repository (password manager attachment, offline drive).
#   CUSTODY_PASSPHRASE_FILE=/abs/path bash scripts/custody.sh export <new-bundle-file>
#   CUSTODY_PASSPHRASE_FILE=/abs/path bash scripts/custody.sh verify <bundle>    names, integrity, and whether it matches the live files
#   CUSTODY_PASSPHRASE_FILE=/abs/path bash scripts/custody.sh restore <bundle> <new-empty-dir>   new host: files back, mode 600
# Format: ciphertext followed by a 32-byte HMAC-SHA256 (encrypt-then-MAC, key derived separately from the passphrase) that is checked BEFORE
# anything is decrypted or extracted. Bundled when present: stack.env (POSTGRES_PASSWORD, APP_DB_PASSWORD, BETTER_AUTH_SECRET, MARKETPLACE_CREDENTIAL_KEYS), backup.env,
# the local and off-site Restic password files, the off-site SSH key and known_hosts. AES-256-CBC with PBKDF2 (600000 iterations) under an
# HMAC, plus a SHA-256 manifest inside, so a wrong passphrase, a damaged or a tampered file is refused. The passphrase is a FILE (never argv or the environment)
# and must differ from the Restic passwords. Nothing is printed except file NAMES; no secret value is ever shown.
# Re-run export after every rotation (stack:init, a new MARKETPLACE_CREDENTIAL_KEYS entry, a new key). Test seams: STACK_ENV_FILE,
# BACKUP_ENV_FILE, BK_OPENSSL.
set -euo pipefail
umask 077
# shellcheck source=lib/backup-common.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/backup-common.sh"

ITER=600000
cmd="${1:-}"; shift || true
pp="${CUSTODY_PASSPHRASE_FILE:-}"
[[ "$cmd" == export || "$cmd" == verify || "$cmd" == restore ]] || { sed -n '2,15p' "${BASH_SOURCE[0]}"; exit 2; }
private_file CUSTODY_PASSPHRASE_FILE "$pp"
command -v "$BK_OPENSSL" >/dev/null 2>&1 || die "openssl is required"

# name=source pairs of what is bundled (source may be absent: that name is skipped).
sources() {
  printf '%s\n' "stack.env=$STACK_ENV_FILE" "backup.env=$BACKUP_ENV_FILE" "restic.password=$(password_file)" \
    "offsite.password=$(setting BACKUP_OFFSITE_PASSWORD_FILE)" "offsite.key=$(setting BACKUP_OFFSITE_KEY_FILE)" \
    "offsite_known_hosts=$(setting BACKUP_OFFSITE_KNOWN_HOSTS)"
}
enc() { "$BK_OPENSSL" enc -aes-256-cbc -md sha256 -pbkdf2 -iter "$ITER" -salt -pass "file:$pp" "$@"; }
# mac sign|check FILE: HMAC-SHA256 of the ciphertext with a key derived from the passphrase FILE (PBKDF2, separate salt string).
# sign appends the 32-byte tag; check compares in constant time. The passphrase is read from its file by python, never from argv.
mac() {
  python3 -I - "$1" "$2" "$pp" <<'PY'
import hashlib, hmac, sys
mode, path, pw = sys.argv[1:4]
key = hashlib.pbkdf2_hmac("sha256", open(pw, "rb").read().rstrip(b"\n"), b"marketplace-custody-mac-v1", 200000)
if mode == "sign":
    data = open(path, "rb").read()
    open(path, "ab").write(hmac.new(key, data, "sha256").digest())
else:
    raw = open(path, "rb").read()
    body, tag = raw[:-32], raw[-32:]
    sys.exit(0 if len(raw) > 32 and hmac.compare_digest(hmac.new(key, body, "sha256").digest(), tag) else 1)
PY
}

# unpack BUNDLE DIR: check the MAC, decrypt, require plain files with plain names only, extract, check the manifest.
unpack() {
  mac check "$1" || die "could not open the bundle (wrong passphrase file, or the bundle was changed or damaged)"
  head -c "$(( $(wc -c < "$1") - 32 ))" "$1" > "$2/.ct"
  enc -d -in "$2/.ct" > "$2/.tar" 2>/dev/null || die "could not decrypt the bundle"
  rm -f "$2/.ct"
  local ent
  while IFS= read -r ent; do
    [[ "${ent:0:1}" == "-" ]] || die "the bundle holds something other than plain files; refusing to extract it"
  done < <(tar -tvf "$2/.tar" 2>/dev/null)
  while IFS= read -r ent; do
    ent="${ent#./}"; [[ "$ent" =~ ^[A-Za-z0-9_.]+$ && "$ent" != .* ]] || die "the bundle holds an unexpected file name; refusing to extract it"
  done < <(tar -tf "$2/.tar" 2>/dev/null)
  tar -x -C "$2" -f "$2/.tar" -o 2>/dev/null || die "could not extract the bundle"
  rm -f "$2/.tar"
  [[ -s "$2/MANIFEST.sha256" ]] || die "the bundle has no manifest"
  local name sum
  while read -r sum name; do
    [[ -f "$2/$name" && ! -L "$2/$name" ]] || die "the bundle lacks $name"
    [[ "$(sha256_of "$2/$name")" == "$sum" ]] || die "$name does not match the bundle manifest (damaged)"
  done < "$2/MANIFEST.sha256"
}

W="$(mktemp -d)"; trap 'rm -rf "$W"' EXIT

case "$cmd" in
  export)
    out="${1:-}"; [[ -n "$out" && "$out" == /* ]] || die "usage: custody.sh export <absolute path of a NEW bundle file>"
    [[ ! -e "$out" ]] || die "$out exists; refusing to overwrite"
    case "$out" in "$BK_ROOT"/*) git -C "$BK_ROOT" check-ignore -q "$out" || die "$out is inside the repository and not git-ignored" ;; esac
    n=0
    while IFS== read -r name src; do
      [[ -n "$src" && -f "$src" ]] || continue
      # The bundle's own passphrase must not be the thing it protects.
      if cmp -s "$src" "$pp" 2>/dev/null || [[ "$name" == *password && "$(head -1 "$src" | tr -d '[:space:]')" == "$(head -1 "$pp" | tr -d '[:space:]')" ]]; then die "the custody passphrase file must differ from $name"; fi
      cp "$src" "$W/$name"; n=$((n+1))
    done < <(sources)
    [[ -f "$W/stack.env" ]] || die "stack.env not found ($STACK_ENV_FILE); nothing worth bundling"
    names="$(cd "$W" && ls)"
    while IFS= read -r f; do printf '%s %s\n' "$(sha256_of "$W/$f")" "$f"; done <<<"$names" > "$W/MANIFEST.sha256.new"
    mv "$W/MANIFEST.sha256.new" "$W/MANIFEST.sha256"
    ( cd "$W" && COPYFILE_DISABLE=1 tar -cf - ./* ) | enc -out "$out"
    chmod 600 "$out"; mac sign "$out"
    note "bundle written: $n file(s) ($(cut -d' ' -f2 "$W/MANIFEST.sha256" | grep -v '^MANIFEST' | tr '\n' ' '))"
    note "store it AWAY from this host and from the Restic repository, and keep its passphrase elsewhere again"
    ;;
  verify)
    b="${1:-}"; [[ -f "$b" ]] || die "usage: custody.sh verify <bundle>"
    unpack "$b" "$W"
    stale=0
    while read -r sum name; do
      [[ "$name" == MANIFEST.sha256 ]] && continue
      src=""; while IFS== read -r n s2; do [[ "$n" == "$name" ]] && src="$s2"; done < <(sources)
      if [[ -n "$src" && -f "$src" ]]; then
        if [[ "$(sha256_of "$src")" == "$sum" ]]; then echo "  $name: current"; else echo "  $name: DIFFERS from the live file (rotated since the export?)"; stale=1; fi
      else echo "  $name: in the bundle; no live file here"; fi
    done < "$W/MANIFEST.sha256"
    [[ $stale -eq 0 ]] && note "bundle verified and matches the live files" || note "bundle verified; re-run export if the differences are expected"
    ;;
  restore)
    b="${1:-}"; d="${2:-}"
    [[ -f "$b" && -n "$d" && "$d" == /* ]] || die "usage: custody.sh restore <bundle> <absolute path of a new empty directory>"
    [[ ! -e "$d" || -z "$(ls -A "$d")" ]] || die "$d is not empty"
    mkdir -p "$d"; unpack "$b" "$W"
    for f in "$W"/*; do [[ "$(basename "$f")" == MANIFEST.sha256 ]] || install -m 600 "$f" "$d/$(basename "$f")"; done
    note "restored into $d (mode 600). Put stack.env at infrastructure/docker/stack.env, edit the paths in backup.env, then remove this directory."
    ;;
esac
