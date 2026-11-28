#!/bin/sh
# Storage reconcile (task I06, docs/storage.md "Backups"). POSIX sh: runs inside the restic image (busybox) as uid 1000 against the
# RESTORED volume, and on the host in tests.
#   storage-reconcile.sh <storage-root> <rows-file>
# <rows-file>: one line per object the database knows, `key|sha256|bytes` (originals from product_images, derivatives from its
# `variants`; sha256 and bytes may be empty). Each key must match the storage key grammar (originals/ or derivatives/ followed by
# segments [A-Za-z0-9][A-Za-z0-9._-]*): anything else (`..`, a leading `/`, control characters, `|`, a line that is not exactly three
# fields) is INVALID and is never read. For a valid row the file must exist as a regular file (not a symlink), have the stored size
# and, when a sha256 is given, hash to it. Files under originals/ and derivatives/ that no row names are ORPHANS: REPORT ONLY, never
# deleted (an upload writes its file before its row). tmp/ is ignored. Exit 1 on any invalid, missing or mismatching row.
# Prints counts and at most 20 relative keys per run (keys are relative paths, never contents or absolute paths; an invalid key is
# not echoed, only its line number).
root="$1"; rows="$2"
[ -d "$root" ] && [ -f "$rows" ] || { echo "usage: storage-reconcile.sh <storage-root> <rows-file>" >&2; exit 2; }
tmp="${TMPDIR:-/tmp}/reconcile.$$"; mkdir -p "$tmp" || exit 2
trap 'rm -f "$tmp"/keys "$tmp"/files "$tmp"/problems; rmdir "$tmp" 2>/dev/null' EXIT
: > "$tmp/problems"; : > "$tmp/keys"
n=0; missing=0; bad=0; invalid=0; lineno=0
while IFS= read -r line || [ -n "$line" ]; do
  lineno=$((lineno + 1))
  [ -n "$line" ] || continue
  n=$((n + 1))
  # Exactly three fields; the key must match the grammar (this also rules out control characters, `|`, `..` and absolute paths).
  fields=$(printf '%s' "$line" | awk -F'|' '{ print NF }')
  key=${line%%|*}; rest=${line#*|}; sha=${rest%%|*}; bytes=${rest#*|}
  if [ "$fields" != 3 ] || ! printf '%s\n' "$key" | grep -Eqx '(originals|derivatives)(/[A-Za-z0-9][A-Za-z0-9._-]*)+' \
     || [ "$(printf '%s' "$key" | wc -l | tr -d ' ')" != 0 ]; then
    invalid=$((invalid + 1)); echo "INVALID_KEY row $lineno (not read)" >> "$tmp/problems"; continue
  fi
  printf '%s\n' "$key" >> "$tmp/keys"
  f="$root/$key"
  if [ -L "$f" ] || [ ! -f "$f" ]; then missing=$((missing + 1)); echo "MISSING $key" >> "$tmp/problems"; continue; fi
  size=$(wc -c < "$f" | tr -d ' ')
  if [ -n "$bytes" ] && [ "$size" != "$bytes" ]; then bad=$((bad + 1)); echo "SIZE_MISMATCH $key" >> "$tmp/problems"; continue; fi
  if [ -n "$sha" ]; then
    got=$(sha256sum < "$f" 2>/dev/null || shasum -a 256 < "$f")
    got=${got%% *}
    if [ "$got" != "$sha" ]; then bad=$((bad + 1)); echo "SHA_MISMATCH $key" >> "$tmp/problems"; fi
  fi
done < "$rows"
(cd "$root" && find originals derivatives -type f 2>/dev/null | sort) > "$tmp/files"
orphans=$(grep -vxFf "$tmp/keys" "$tmp/files" | wc -l | tr -d ' ')
grep -vxFf "$tmp/keys" "$tmp/files" | sed 's/^/ORPHAN /' >> "$tmp/problems"
files=$(wc -l < "$tmp/files" | tr -d ' ')
echo "reconcile: rows=$n files=$files invalid=$invalid missing=$missing mismatched=$bad orphans=$orphans (orphans are reported only, never deleted)"
head -20 "$tmp/problems"
[ "$invalid" -eq 0 ] && [ "$missing" -eq 0 ] && [ "$bad" -eq 0 ]
