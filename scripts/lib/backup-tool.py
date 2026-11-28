#!/usr/bin/env python3
"""JSON helpers for scripts/backup.sh and scripts/restore.sh (task I06). Standard library only.

Subcommands:
  manifest  build the backup manifest from facts passed as arguments; refuses (exit 2) if any secret value (environment, the
            stack and backup env files, the Restic password file) appears in the output. The manifest has a fixed set of keys: no environment, no URLs, no credentials.
  pick      resolve a snapshot selector (run id, snapshot id or prefix, or `latest`) in `restic snapshots --json` output.
  compare   compare restored counts and migration state with a manifest; prints one PASS/FAIL line per check, exit 1 on any FAIL.
  state     append one JSON line to the backup state file (the source for backup status, R30).
"""
import argparse, json, os, re, sys

SECRET_ENV = ("RESTIC_PASSWORD", "POSTGRES_PASSWORD", "APP_DB_PASSWORD", "BETTER_AUTH_SECRET", "BETTER_AUTH_SECRETS", "PGPASSWORD")
MANIFEST_KEYS = ("schema_version", "run_id", "created_at", "git", "app_version", "database", "quiesced", "dump", "migrations",
                 "graphile_worker", "row_counts", "storage", "tools")


def _env_file_pairs(path):
    pairs = {}
    try:
        for line in open(path):
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                pairs[k.strip()] = v.strip().strip('"').strip("'")
    except OSError:
        pass
    return pairs


def secret_values():
    """Every secret this run could know: the process environment AND the values in the stack and backup env files (the scripts
    export STACK_ENV_FILE and BACKUP_ENV_FILE) AND the content of the Restic password file. Values shorter than 8 characters are
    ignored (too likely to collide with ordinary text)."""
    vals = [os.environ.get(k, "") for k in SECRET_ENV]
    pw_files = [os.environ.get("BACKUP_PASSWORD_FILE", "")]
    for var in ("STACK_ENV_FILE", "BACKUP_ENV_FILE"):
        pairs = _env_file_pairs(os.environ.get(var, "")) if os.environ.get(var) else {}
        vals += [pairs[k] for k in SECRET_ENV if k in pairs]
        pw_files.append(pairs.get("BACKUP_PASSWORD_FILE", ""))
    for f in pw_files:
        if f:
            try:
                vals.append(open(f).read().strip())
            except OSError:
                pass
    return [v for v in vals if len(v) >= 8]


def refuse_secrets(text):
    for v in secret_values():
        if v in text:
            print("refusing: a secret value (environment, env file or password file) appears in the output", file=sys.stderr)
            sys.exit(2)
    if re.search(r"postgres(ql)?://[^\s\"']*:[^\s\"'@]+@", text):
        print("refusing: the output contains a database URL with a password", file=sys.stderr)
        sys.exit(2)


def read_pairs(path):
    out = {}
    for line in open(path):
        line = line.rstrip("\n")
        if line:
            k, v = line.rsplit("|", 1)
            out[k] = int(v)
    return out


def read_row(path):
    return open(path).read().strip().split("|")


def cmd_manifest(a):
    mig = read_row(a.migrations)
    gr = read_row(a.graphile)
    toc = [l for l in open(a.toc).read().splitlines() if l and not l.startswith(";")]
    # `SCHEMA - x` lines name non-default schemas; the default `public` schema only shows up through its objects.
    schemas = set()
    for l in toc:
        m = re.search(r"\bSCHEMA - (\S+)|\bTABLE (?:DATA )?(\w+) ", l)
        if m:
            schemas.add(m.group(1) or m.group(2))
    schemas = sorted(schemas)
    tools = dict(t.split("=", 1) for t in a.tool)
    manifest = {
        "schema_version": 1,
        "run_id": a.run_id,
        "created_at": a.created_at,
        "git": {"commit": a.git_commit, "dirty": a.git_dirty == "true"},
        "app_version": a.app_version,
        "database": a.database,
        "quiesced": a.quiesced == "true",
        "dump": {
            "file": "marketplace.dump",
            "format": "pg_dump custom",
            "bytes": os.path.getsize(a.dump_file),
            "sha256": a.dump_sha256,
            "toc_entries": len(toc),
            "table_data_entries": sum(1 for l in toc if " TABLE DATA " in l),
            "schemas": schemas,
        },
        "migrations": {"count": int(mig[0]), "last_created_at": int(mig[1]), "last_hash": mig[2], "journal_entries": a.journal_count},
        "graphile_worker": {"present": gr[0] == "true", "migrations": int(gr[1])},
        "row_counts": read_pairs(a.counts),
        "storage": {"files": a.storage_files, "bytes": a.storage_bytes, "excluded": ["tmp/"]},
        "tools": tools,
    }
    assert tuple(manifest) == MANIFEST_KEYS
    text = json.dumps(manifest, indent=2, sort_keys=False) + "\n"
    refuse_secrets(text)
    with open(a.out, "w") as f:
        f.write(text)


def cmd_pick(a):
    snaps = json.load(open(a.snapshots))
    snaps = [s for s in snaps if "marketplace" in (s.get("tags") or [])]
    run_of = lambda s: next((t[4:] for t in s.get("tags", []) if t.startswith("run:")), "")
    if a.selector == "latest":
        snaps.sort(key=lambda s: s["time"])
        hit = snaps[-1:] if snaps else []
    else:
        hit = [s for s in snaps if run_of(s) == a.selector or s["id"].startswith(a.selector) or s.get("short_id") == a.selector]
    if len(hit) != 1:
        sys.exit(f"selector matches {len(hit)} snapshots (expected exactly 1)")
    print(hit[0]["id"], run_of(hit[0]))


def cmd_compare(a):
    m = json.load(open(a.manifest))
    counts = read_pairs(a.counts)
    mig = read_row(a.migrations)
    bad = 0

    def line(ok, msg):
        nonlocal bad
        print(("PASS " if ok else "FAIL ") + msg)
        bad += 0 if ok else 1

    exp = m["row_counts"]
    diff = sorted(k for k in set(exp) | set(counts) if exp.get(k) != counts.get(k))
    hint = "" if m["quiesced"] else " (the backup was taken while the stack was running: live writes may explain a small drift; rerun with --quiesce)"
    line(not diff, f"row counts: {len(exp)} tables compared" + ("" if not diff else "; differ: " + ", ".join(f"{k} manifest={exp.get(k)} restored={counts.get(k)}" for k in diff[:10]) + hint))
    mm = m["migrations"]
    line(int(mig[0]) == mm["count"] and mig[2] == mm["last_hash"], f"migration state: {mig[0]} applied, last hash matches manifest" if int(mig[0]) == mm["count"] and mig[2] == mm["last_hash"] else f"migration state differs (restored {mig[0]} vs manifest {mm['count']})")
    sys.exit(1 if bad else 0)


def cmd_state(a):
    rec = {"run_id": a.run_id, "status": a.status, "finished_at": a.finished_at, "stage": a.stage}
    for kv in a.kv:
        k, v = kv.split("=", 1)
        rec[k] = v
    text = json.dumps(rec, sort_keys=True)
    refuse_secrets(text)
    os.makedirs(os.path.dirname(a.file), exist_ok=True)
    with open(a.file, "a") as f:
        f.write(text + "\n")


def main():
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)
    m = sub.add_parser("manifest")
    for n in ("run-id", "created-at", "git-commit", "git-dirty", "app-version", "database", "quiesced", "dump-file", "dump-sha256",
              "toc", "counts", "migrations", "graphile", "out"):
        m.add_argument("--" + n, required=True)
    m.add_argument("--journal-count", type=int, required=True)
    m.add_argument("--storage-files", type=int, required=True)
    m.add_argument("--storage-bytes", type=int, required=True)
    m.add_argument("--tool", action="append", default=[])
    m.set_defaults(fn=cmd_manifest)
    k = sub.add_parser("pick"); k.add_argument("--snapshots", required=True); k.add_argument("--selector", required=True); k.set_defaults(fn=cmd_pick)
    c = sub.add_parser("compare")
    for n in ("manifest", "counts", "migrations"):
        c.add_argument("--" + n, required=True)
    c.set_defaults(fn=cmd_compare)
    s = sub.add_parser("state")
    for n in ("file", "run-id", "status", "finished-at", "stage"):
        s.add_argument("--" + n, required=True)
    s.add_argument("--kv", action="append", default=[])
    s.set_defaults(fn=cmd_state)
    a = p.parse_args()
    # argparse keeps dashes as underscores
    a.fn(a)


if __name__ == "__main__":
    main()
