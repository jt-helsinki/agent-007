#!/usr/bin/env python3
"""Tracker tool for the agent workflows (called through scripts/board.sh).

One command replaces a chain of `gh` calls, so a workflow spends one turn instead of five.

Read (no side effects):
  task <ID|#n>                 one task: status, dependencies and decisions with their state, acceptance, last comments
  next [--phase P0] [--all]    dependency-ready tasks plus what is active and why others wait
  decisions [--for ID|--full N] open and proposed decisions with the tasks that need them
  overview                     per-milestone progress, active tasks, decision counts
  ref <ID|P0>                  "number|ID|slug|title|milestone" for scripts
Write (BOARD_DRY=1 prints instead of changing anything):
  status <n> <proposed|ready|in-progress|in-review|blocked>   label + board card together
  comment <n> <body-file>      post evidence
  add <n>                      put an issue on the board
  sync                         reconcile every task card with its issue (closed = Done); prints only changes
  decide <n> <accepted|rejected|superseded> <comment-file> --user-selected
                               record a decision the USER selected: comment, relabel, close
  new-decision <title> <body-file>  open a new decision issue; prints its number
  relink <n> --replace <old> <new> | --append <new>   edit a task's Decisions/Depends on line
                               (use when a decision is split, or a new dependency is found,
                               instead of hand-writing gh issue edit --body)
  evidence <n> [--notes file] [--base ref]   post a standard evidence comment (branch, diff stat, last checks)
  packet <ID> [--base ref] [--max-bytes N]   write temp/review-packet-<ID>.md for reviewers; prints the path
"""
import datetime
import json
import os
import re
import subprocess
import sys

REPO = "jt-helsinki/agent-007"
OWNER = "jt-helsinki"
PROJECT_NUMBER = 1
PROJECT_ID = "PVT_kwHOAT54qM4Btkr7"
STATUS_FIELD = "PVTSSF_lAHOAT54qM4Btkr7zhrti1s"
OPTION = {"proposed": "997e0c6c", "ready": "90b97afe", "in-progress": "aef6a1db",
          "in-review": "57dc4662", "blocked": "637b674d", "done": "c9ef11b2"}
BOARD_NAME = {"proposed": "Proposed", "ready": "Ready", "in-progress": "In progress",
              "in-review": "In review", "blocked": "Blocked", "done": "Done"}
STATUS_LABELS = ["status:" + s for s in ("proposed", "ready", "in-progress", "in-review", "blocked")]
DECISION_LABELS = ["decision:open", "decision:proposed", "decision:accepted",
                   "decision:superseded", "decision:rejected"]
DRY = os.environ.get("BOARD_DRY") == "1"
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def die(msg, code=2):
    print(msg, file=sys.stderr)
    sys.exit(code)


def gh(*args, check=True):
    r = subprocess.run(["gh", *args], capture_output=True, text=True)
    if r.returncode != 0 and check:
        die(f"gh {' '.join(args[:3])} failed: {r.stderr.strip()}", 1)
    return r.stdout


def git(*args, check=False):
    r = subprocess.run(["git", "-C", ROOT, *args], capture_output=True, text=True)
    if r.returncode != 0 and check:
        die(f"git {' '.join(args[:2])} failed: {r.stderr.strip()}", 1)
    return r.stdout.strip()


def write_gh(*args):
    """A gh call that changes something; printed instead of run under BOARD_DRY=1."""
    if DRY:
        print("DRY gh " + " ".join(args)[:200])
        return ""
    return gh(*args)


def labels_of(issue):
    return [l["name"] for l in issue["labels"]]


def status_of(issue):
    if issue["state"] == "CLOSED":
        return "done"
    for l in labels_of(issue):
        if l.startswith("status:"):
            return l.split(":", 1)[1]
    return "proposed"


def decision_state(issue):
    for l in labels_of(issue):
        if l.startswith("decision:"):
            return l.split(":", 1)[1]
    return "open"


def load():
    fields = "number,title,state,labels,milestone,body"
    tasks = json.loads(gh("issue", "list", "--repo", REPO, "--label", "task", "--state", "all",
                          "--limit", "300", "--json", fields))
    decs = json.loads(gh("issue", "list", "--repo", REPO, "--label", "decision", "--state", "all",
                         "--limit", "300", "--json", fields))
    return ({i["number"]: i for i in tasks}, {i["number"]: i for i in decs})


def tid(issue):
    return issue["title"].split(":", 1)[0].strip()


def phase(issue):
    return (issue["milestone"] or {}).get("title", "-")


def phase_id(issue):
    return phase(issue).split(" ", 1)[0]


def line_field(body, name):
    m = re.search(r"\*\*" + re.escape(name) + r":\*\*\s*(.+)", body or "")
    return m.group(1).strip() if m else ""


def blockers(t, tasks, decs):
    """Why a task cannot start: unmet task dependencies, open phase exits, unaccepted decisions."""
    out = []
    deps = line_field(t["body"], "Depends on")
    for n in re.findall(r"#(\d+)", deps):
        d = tasks.get(int(n))
        if d and d["state"] != "CLOSED":
            out.append(f"{tid(d)} not done")
    for title in sorted({phase(i) for i in tasks.values()}):
        if f"{title} exit" in deps:
            open_n = sum(1 for i in tasks.values() if phase(i) == title and i["state"] != "CLOSED")
            if open_n:
                out.append(f"{title.split(' ', 1)[0]} exit ({open_n} open)")
    for n in re.findall(r"#(\d+)", line_field(t["body"], "Decisions")):
        d = decs.get(int(n))
        if d and decision_state(d) != "accepted":
            out.append(f"decision #{n} {decision_title_id(d)} {decision_state(d)}")
    return out


def decision_title_id(d):
    t = d["title"]
    return t.split(":", 1)[0] if re.match(r"^A\d+:", t) else "open-question"


def resolve(ref, tasks):
    ref = ref.strip()
    m = re.fullmatch(r"#?(\d+)", ref)
    if m and int(m.group(1)) in tasks:
        return tasks[int(m.group(1))]
    for i in tasks.values():
        if tid(i).lower() == ref.lower():
            return i
    die(f"no task matches '{ref}'")


def slugify(text, n=40):
    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")[:n].strip("-")


# ---------------------------------------------------------------- read commands
def cmd_task(args):
    if not args:
        die("usage: task <ID|#n>")
    tasks, decs = load()
    t = resolve(args[0], tasks)
    n = t["number"]
    print(f"#{n} {t['title']}  [{phase(t)}]  status={status_of(t)}  {t['state']}")
    deps = line_field(t["body"], "Depends on")
    print("Depends on:", end=" ")
    parts = []
    for m in re.findall(r"#(\d+)", deps):
        d = tasks.get(int(m))
        parts.append(f"#{m} {tid(d)} ({'done' if d['state'] == 'CLOSED' else status_of(d)})" if d else f"#{m}")
    for title in sorted({phase(i) for i in tasks.values()}):
        if f"{title} exit" in deps:
            open_n = sum(1 for i in tasks.values() if phase(i) == title and i["state"] != "CLOSED")
            parts.append(f"{title.split(' ', 1)[0]} exit ({open_n} open)")
    print(", ".join(parts) or "none")
    print("Decisions:", end=" ")
    parts = []
    for m in re.findall(r"#(\d+)", line_field(t["body"], "Decisions")):
        d = decs.get(int(m))
        parts.append(f"#{m} {decision_title_id(d)} ({decision_state(d)})" if d else f"#{m}")
    print(", ".join(parts) or "none")
    b = blockers(t, tasks, decs)
    print("READY to start" if not b and t["state"] != "CLOSED" else ("Waiting on: " + "; ".join(b) if b else "Closed"))
    m = re.search(r"## Deliverable and acceptance\n(.+?)(?:\n## |\Z)", t["body"] or "", re.S)
    print("Acceptance:", m.group(1).strip() if m else "(none)")
    comments = json.loads(gh("issue", "view", str(n), "--repo", REPO, "--json", "comments"))["comments"]
    print(f"Comments: {len(comments)}")
    for c in comments[-2:]:
        body = " ".join(c["body"].split())
        print(f"  [{c['createdAt'][:16]}] {body[:400]}{'…' if len(body) > 400 else ''}")


def cmd_next(args):
    only = args[args.index("--phase") + 1] if "--phase" in args else None
    show_all = "--all" in args
    tasks, decs = load()
    ready, waiting, active = [], [], []
    for t in sorted(tasks.values(), key=lambda i: (phase_id(i), tid(i))):
        if t["state"] == "CLOSED" or (only and phase_id(t) != only):
            continue
        s = status_of(t)
        if s in ("in-progress", "in-review", "blocked"):
            active.append(t)
            continue
        b = blockers(t, tasks, decs)
        (waiting if b else ready).append((t, b))
    print(f"READY ({len(ready)}):")
    for t, _ in ready:
        print(f"  #{t['number']:<3} {tid(t):<6} {t['title'].split(': ', 1)[1]}  [{phase_id(t)}]  {status_of(t)}")
    print(f"ACTIVE ({len(active)}):")
    for t in active:
        print(f"  #{t['number']:<3} {tid(t):<6} {status_of(t)}  {t['title'].split(': ', 1)[1]}")
    print(f"WAITING ({len(waiting)}):" + ("" if show_all else "  (--all for the reasons)"))
    if show_all:
        for t, b in waiting:
            print(f"  #{t['number']:<3} {tid(t):<6} {'; '.join(b)}")
    else:
        reasons = {}
        for _, b in waiting:
            for r in b:
                key = r.split(" (")[0]
                reasons[key] = reasons.get(key, 0) + 1
        for r, c in sorted(reasons.items(), key=lambda x: -x[1])[:8]:
            print(f"  {c:>2} waiting on {r}")


def first_sentence(body):
    for heading in ("Rationale and trade-off", "Question", "Decision"):
        m = re.search(r"## " + heading + r"\n(.+?)(?:\n\n|\n## |\Z)", body or "", re.S)
        if m:
            return " ".join(m.group(1).split())[:220]
    return " ".join((body or "").split())[:220]


def cmd_decisions(args):
    tasks, decs = load()
    needed = {}
    for t in tasks.values():
        for n in re.findall(r"#(\d+)", line_field(t["body"], "Decisions")):
            needed.setdefault(int(n), []).append(tid(t))
    if "--full" in args:
        n = int(args[args.index("--full") + 1])
        d = decs[n]
        print(f"#{n} {d['title']}  [{decision_state(d)}]  needed by: {', '.join(sorted(needed.get(n, []))) or '-'}\n{d['body']}")
        return
    only = None
    if "--for" in args:
        only = resolve(args[args.index("--for") + 1], tasks)
    rows = []
    for n, d in sorted(decs.items()):
        if decision_state(d) not in ("open", "proposed"):
            continue
        if only and n not in [int(x) for x in re.findall(r"#(\d+)", line_field(only["body"], "Decisions"))]:
            continue
        rows.append((n, d))
    print(f"{len(rows)} undecided:")
    for n, d in rows:
        print(f"  #{n:<3} {decision_title_id(d):<13} [{decision_state(d)}] needed by: {', '.join(sorted(needed.get(n, []))) or '-'}")
        print(f"       {d['title'].split(': ', 1)[-1][:110]} -- {first_sentence(d['body'])[:140]}")


def cmd_overview(_):
    tasks, decs = load()
    by = {}
    for t in tasks.values():
        by.setdefault(phase(t), []).append(t)
    for title in sorted(by):
        ts = by[title]
        c = {}
        for t in ts:
            c[status_of(t)] = c.get(status_of(t), 0) + 1
        bits = " ".join(f"{k}={v}" for k, v in sorted(c.items()) if k != "done")
        print(f"{title}: {c.get('done', 0)}/{len(ts)} done  {bits}")
    act = [t for t in tasks.values() if status_of(t) in ("in-progress", "in-review", "blocked")]
    if act:
        print("Active:", "; ".join(f"{tid(t)} {status_of(t)}" for t in sorted(act, key=tid)))
    dc = {}
    for d in decs.values():
        dc[decision_state(d)] = dc.get(decision_state(d), 0) + 1
    print("Decisions:", " ".join(f"{k}={v}" for k, v in sorted(dc.items())))


def cmd_ref(args):
    if not args:
        die("usage: ref <ID|P0>")
    if re.fullmatch(r"P\d", args[0]):
        tasks, _ = load()
        for i in tasks.values():
            if phase_id(i) == args[0]:
                title = phase(i)
                print(f"|{args[0]}|{slugify(title.split(' ', 1)[1])}|{title}|{title}")
                return
        die(f"no milestone {args[0]}")
    tasks, _ = load()
    t = resolve(args[0], tasks)
    print(f"{t['number']}|{tid(t)}|{slugify(t['title'].split(': ', 1)[1])}|{t['title'].split(': ', 1)[1]}|{phase(t)}")


# --------------------------------------------------------------- write commands
def item_map():
    items = json.loads(gh("project", "item-list", str(PROJECT_NUMBER), "--owner", OWNER,
                          "--limit", "500", "--format", "json"))["items"]
    return {i["content"]["number"]: i for i in items if i.get("content", {}).get("number")}


def set_card(n, state, items):
    item = items.get(n)
    if item is None:
        if DRY:
            print(f"DRY add #{n} to board")
            return
        out = json.loads(gh("project", "item-add", str(PROJECT_NUMBER), "--owner", OWNER,
                            "--url", f"https://github.com/{REPO}/issues/{n}", "--format", "json"))
        item = {"id": out["id"], "status": None}
    if item.get("status") == BOARD_NAME[state]:
        return
    write_gh("project", "item-edit", "--project-id", PROJECT_ID, "--id", item["id"],
             "--field-id", STATUS_FIELD, "--single-select-option-id", OPTION[state])


def cmd_status(args):
    if len(args) != 2 or args[1] not in OPTION or args[1] == "done":
        die("usage: status <issue> <proposed|ready|in-progress|in-review|blocked>  "
            "(done happens when the PR merges; then run sync)")
    n, state = int(args[0]), args[1]
    cur = json.loads(gh("issue", "view", str(n), "--repo", REPO, "--json", "labels,state"))
    names = [l["name"] for l in cur["labels"]]
    remove = [l for l in STATUS_LABELS if l in names and l != f"status:{state}"]
    add = [] if f"status:{state}" in names else [f"status:{state}"]
    if remove or add:
        a = ["issue", "edit", str(n), "--repo", REPO]
        for l in remove:
            a += ["--remove-label", l]
        for l in add:
            a += ["--add-label", l]
        write_gh(*a)
    set_card(n, state, item_map())
    print(f"#{n} -> {state} (label + board)")


def cmd_comment(args):
    if len(args) != 2:
        die("usage: comment <issue> <body-file>")
    write_gh("issue", "comment", args[0], "--repo", REPO, "--body-file", args[1])


def cmd_add(args):
    n = int(args[0])
    set_card(n, "proposed", item_map())
    print(f"#{n} on board")


def cmd_sync(_):
    tasks, _d = load()
    items = item_map()
    changes = same = 0
    for n, t in sorted(tasks.items()):
        want = status_of(t)
        have = (items.get(n) or {}).get("status")
        if have == BOARD_NAME[want]:
            same += 1
            continue
        set_card(n, want, items)
        print(f"#{n} {tid(t)}: {have or 'not on board'} -> {BOARD_NAME[want]}")
        changes += 1
    print(f"sync: {changes} changed, {same} already correct")


def cmd_decide(args):
    if len(args) < 3 or "--user-selected" not in args:
        die("usage: decide <issue> <accepted|rejected|superseded> <comment-file> --user-selected\n"
            "Only run this after the user picked the option (AskUserQuestion). Agents never decide.")
    n, outcome, path = int(args[0]), args[1], args[2]
    if outcome not in ("accepted", "rejected", "superseded"):
        die("outcome must be accepted, rejected or superseded")
    cur = json.loads(gh("issue", "view", str(n), "--repo", REPO, "--json", "labels"))
    names = [l["name"] for l in cur["labels"]]
    if "decision" not in names:
        die(f"#{n} is not a decision issue")
    when = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    body = open(path).read().strip()
    tmp = os.path.join(os.environ.get("TMPDIR", "/tmp"), f"decide-{n}.md")
    open(tmp, "w").write(f"**Decision: {outcome}** ({when}). Selected by the user in the Claude Code session.\n\n{body}\n")
    write_gh("issue", "comment", str(n), "--repo", REPO, "--body-file", tmp)
    a = ["issue", "edit", str(n), "--repo", REPO, "--add-label", f"decision:{outcome}"]
    for l in DECISION_LABELS:
        if l in names and l != f"decision:{outcome}":
            a += ["--remove-label", l]
    write_gh(*a)
    write_gh("issue", "close", str(n), "--repo", REPO, "--reason", "not planned" if outcome == "rejected" else "completed")
    print(f"#{n} -> {outcome} and closed")


def cmd_new_decision(args):
    if len(args) != 2:
        die("usage: new-decision <title> <body-file>  (title should start 'Open decision: ...' for a "
            "requirements/product gap, or '<ID>:' for an architecture ADR)")
    title, path = args
    body = open(path).read()
    out = write_gh("issue", "create", "--repo", REPO, "--title", title, "--body-file", path,
                   "--label", "decision,decision:open")
    n = out.strip().rsplit("/", 1)[-1] if out else "DRY"
    print(f"#{n} {title}")


def cmd_relink(args):
    """Edit one task's Depends on / Decisions line without hand-writing the body: used when a
    decision is split (one old reference -> several new ones) or a new dependency is discovered."""
    if len(args) < 3 or args[1] not in ("--replace", "--append"):
        die("usage: relink <task> --replace <old-text> <new-text>\n"
            "       relink <task> --append <new-text>   (appends to the Decisions line)")
    n = int(args[0])
    cur = json.loads(gh("issue", "view", str(n), "--repo", REPO, "--json", "body"))["body"]
    if args[1] == "--replace":
        old, new = args[2], args[3]
        if old not in cur:
            die(f"'{old}' not found in #{n}'s body")
        nb = cur.replace(old, new, 1)
    else:
        new = args[2]
        m = re.search(r"(\*\*Decisions:\*\*)(.*)", cur)
        if not m:
            die(f"#{n} has no **Decisions:** line")
        tail = m.group(2).strip()
        nb = cur[:m.start()] + m.group(1) + (f" {new}" if tail == "none" else f" {tail}, {new}") + cur[m.end():]
    tmp = os.path.join(os.environ.get("TMPDIR", "/tmp"), f"relink-{n}.md")
    open(tmp, "w").write(nb)
    write_gh("issue", "edit", str(n), "--repo", REPO, "--body-file", tmp)
    print(f"#{n} relinked")


def checks_summary():
    p = os.path.join(ROOT, "temp", "check-last.md")
    return open(p).read().strip() if os.path.exists(p) else "(scripts/check.sh has not been run in this checkout)"


def default_base():
    """Where this branch started: recorded by `gitflow.sh start`, else HEAD on main (uncommitted work only),
    else origin/main. Never diff a branch against a stale origin/main by accident."""
    br = git("rev-parse", "--abbrev-ref", "HEAD")
    recorded = git("config", "--get", f"branch.{br}.agent-base")
    if recorded:
        return recorded
    return "HEAD" if br in ("main", "master") else "origin/main"


def base_ref(args):
    return args[args.index("--base") + 1] if "--base" in args else default_base()


def cmd_evidence(args):
    if not args:
        die("usage: evidence <issue> [--notes file] [--base ref]")
    n = int(args[0])
    base = base_ref(args)
    mb = git("merge-base", "HEAD", base) or base
    stat = git("diff", "--stat", mb)
    untracked = git("ls-files", "--others", "--exclude-standard")
    notes = ""
    if "--notes" in args:
        notes = open(args[args.index("--notes") + 1]).read().strip()
    when = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    body = [f"**Evidence** ({when})",
            f"Branch `{git('rev-parse', '--abbrev-ref', 'HEAD')}` at `{git('rev-parse', '--short', 'HEAD')}` (base `{base}`)",
            "", "Changed files:", "```", stat or "(none committed or modified)", "```"]
    if untracked:
        body += ["New, not yet committed:", "```", untracked, "```"]
    body += ["", "Checks:", checks_summary()]
    if notes:
        body += ["", notes]
    tmp = os.path.join(os.environ.get("TMPDIR", "/tmp"), f"evidence-{n}.md")
    open(tmp, "w").write("\n".join(body) + "\n")
    if DRY:
        print(open(tmp).read())
        return
    gh("issue", "comment", str(n), "--repo", REPO, "--body-file", tmp)
    print(f"evidence posted on #{n}")


def cmd_packet(args):
    if not args:
        die("usage: packet <ID> [--base ref] [--max-bytes N]")
    tasks, decs = load()
    t = resolve(args[0], tasks)
    base = base_ref(args)
    limit = int(args[args.index("--max-bytes") + 1]) if "--max-bytes" in args else 80000
    mb = git("merge-base", "HEAD", base) or base
    m = re.search(r"## Deliverable and acceptance\n(.+?)(?:\n## |\Z)", t["body"] or "", re.S)
    out = [f"# Review packet: {t['title']}  (issue #{t['number']}, {phase(t)})",
           "", "## Task acceptance", m.group(1).strip() if m else "(none)",
           "", "## Dependencies and decisions", f"Depends on: {line_field(t['body'], 'Depends on') or 'none'}",
           f"Decisions: {line_field(t['body'], 'Decisions') or 'none'}",
           "", "## git status", "```", git("status", "--short") or "(clean)", "```",
           "", "## Checks (scripts/check.sh)", checks_summary(),
           "", f"## Diff stat vs {base}", "```", git("diff", "--stat", mb) or "(none)", "```", "", "## Diff", "```diff"]
    diff = git("diff", mb)
    for f in git("ls-files", "--others", "--exclude-standard").splitlines():
        p = os.path.join(ROOT, f)
        if os.path.isfile(p) and os.path.getsize(p) < 40000:
            r = subprocess.run(["git", "-C", ROOT, "diff", "--no-index", "--", "/dev/null", f],
                               capture_output=True, text=True)
            diff += "\n" + r.stdout
    note = ""
    if len(diff) > limit:
        diff, note = diff[:limit], f"\n[TRUNCATED at {limit} bytes: read the remaining files directly]"
    out += [diff, "```" + note]
    os.makedirs(os.path.join(ROOT, "temp"), exist_ok=True)
    path = os.path.join(ROOT, "temp", f"review-packet-{tid(t)}.md")
    open(path, "w").write("\n".join(out) + "\n")
    print(f"{path}  ({os.path.getsize(path)} bytes). Tell reviewers to Read this file instead of pasting the diff.")


COMMANDS = {"task": cmd_task, "next": cmd_next, "decisions": cmd_decisions, "overview": cmd_overview,
            "ref": cmd_ref, "status": cmd_status, "comment": cmd_comment, "add": cmd_add, "sync": cmd_sync,
            "decide": cmd_decide, "evidence": cmd_evidence, "packet": cmd_packet,
            "new-decision": cmd_new_decision, "relink": cmd_relink}

if __name__ == "__main__":
    if len(sys.argv) < 2 or sys.argv[1] not in COMMANDS:
        print(__doc__, file=sys.stderr)
        sys.exit(2)
    try:
        COMMANDS[sys.argv[1]](sys.argv[2:])
        sys.stdout.flush()
    except BrokenPipeError:
        # Downstream (e.g. `| head`) closed the pipe early; this is not a real failure.
        # Redirect stdout to /dev/null before exit so Python doesn't print a shutdown
        # warning while flushing the now-closed stream.
        os.dup2(os.open(os.devnull, os.O_WRONLY), sys.stdout.fileno())
        sys.exit(0)
