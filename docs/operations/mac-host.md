# Running on a Mac

The Docker stack has been run on **Docker Desktop for arm64 macOS only**, and only as a development machine (README, *Docker stack*; `docs/worker.md`, *Verified and not verified*). Nothing on this page about boot, sleep, power or network changes was tested on a Mac for this guide: the repository contains no launchd file, no power setting and no sleep test (task H01 owns cross-platform and host testing and has not been done). What follows separates **what the code does** (read from the repository, reliable) from **what macOS and Docker Desktop do** (general behaviour, marked **unverified**).

## What the stack needs from the host

- Docker Desktop running. The containers are not started by the repository; `restart: unless-stopped` (every service except the one-shot `migrate`) brings them back **after Docker itself is running**.
- A logged-in session. Docker Desktop is a per-user application: with a Mac that has rebooted and is waiting at the login screen (FileVault asks for the password before anything starts), Docker Desktop is not running and so neither is the stack (unverified; `docs/feasibility.md` lists FileVault and mount availability after reboot as unresearched).
- The repository checkout, with the git-ignored files `infrastructure/docker/stack.env`, `backup.env` and `backup.password` in place.

## Start at boot

There is no installed launch agent. The practical arrangement, all **unverified**:

1. In Docker Desktop's settings, enable the option to start Docker Desktop when you sign in.
2. Enable automatic login or accept that the stack waits for you to sign in after a reboot.
3. Because the services have `restart: unless-stopped`, containers that were running when Docker stopped come back by themselves. If you stopped the stack with `pnpm stack:down`, they stay down; run `pnpm stack:up`.
4. After a reboot, check **Settings > Status** (worker running, Telegram running) and `GET http://127.0.0.1:8088/api/health`.

Do not write a launchd job that runs `docker compose down -v`, and do not run two copies of the stack (one worker only, `docs/worker.md`).

## Sleep and power

The architecture's requirement is that the Mac must not sleep (the display may), and it says not to promise unattended restart until it has been tested (`docs/architecture.md` section 11); neither has been tested. A UPS and an external heartbeat are also called for there and are not built (heartbeat: open decision #81).

A sleeping Mac runs nothing: no order polling, no Telegram polling, no job queue. The system is built to catch up after sleeping, but it cannot do work while asleep. If the owner needs sales noticed promptly (to withdraw a listing sold elsewhere), the host must stay awake. How to prevent sleep (an Energy or Battery setting for the power adapter, or the `caffeinate` command, plus closing the lid on a laptop) is macOS behaviour that is **unverified here**; no power setting is configured by this repository.

What the code does when the host sleeps and wakes (from `docs/worker.md` and `docs/telegram-grouping.md`):

| Thing | Behaviour |
|---|---|
| Worker process | Writes a heartbeat file every 30 s; the container is healthy if it was touched within 90 s. The worker holds a database connection for its single-instance lock; if that connection dies (a network drop) the worker exits 1 and Docker restarts it. A restart releases locks left by the old process and reconciles the job record. A crash costs one attempt of the running job. |
| Jobs queued while asleep | Run after wake (queued jobs are in PostgreSQL). Waiting jobs are shown as late; five minutes of lag raises the attention item "tasks are waiting longer than expected". |
| Order sync | One poll per account about every 2 minutes (default; an internal setting can change it). The cursor moves only after a page is stored and re-reads an overlap of 10 minutes, so a gap is closed on the next successful poll. A sale made while the host is asleep is **not** seen, so other listings of that product are not withdrawn until after wake. That window is a business risk, not a bug. |
| Stale sync | An account is marked stale when its last successful order poll is older than two poll intervals (240 s by default) or its listing comparison is older than 2 hours. The alert `sync_stale` is held back for one poll interval after the worker starts, because everything looks stale when we were the ones down. |
| Telegram | Telegram keeps updates you have not acknowledged for **24 hours**. Sleeping longer loses messages sent to the bot in the gap. After wake the poller resumes where the stored offset says. A worker restart can show a 409 conflict for about 25 s (the old long poll), which resolves itself. |
| Scheduled reports, export cleanup, tmp sweep | Self-rescheduling jobs; they run late after wake and the schedule continues. |
| Backups | Nothing schedules them (see [backup-and-restore.md](backup-and-restore.md)). The banner says "The last backup is more than 48 hours old" when a run is stale. |
| Clock | The "worker not responding" and backup ages are judged on the **database** clock. If Docker Desktop's VM clock lags after a long sleep, ages could look wrong for a short time (unverified). |

## What you will see after waking

All of this appears without any action; it clears by itself when the worker has polled again.

| Where | What | Meaning |
|---|---|---|
| Banner, every screen | "The background worker is not responding" (`worker_stale`) | No heartbeat for 3 minutes. The banner is polled once a minute, so it can appear shortly after wake and persists until the worker beats again. If it stays, see [troubleshooting.md](troubleshooting.md). |
| Banner | "Sales monitoring is behind" (`sync_stale`) | At least one account's order or listing sync is past its threshold. Check the connection on the Accounts section of Settings. |
| Banner | "A marketplace is slowing down sync" (`sync_provider_delay`) | The marketplace asked us to wait or was unavailable; this is not our fault and is never alerted. Resumes by itself. |
| Automation > Status | Attention items: tasks waiting longer than expected (`queue_lag`), a marketplace asking us to slow down (`rate_limited`), per-account sync rows (ok, stale, provider delay with the age and the threshold) | Informational. Not a failure unless it persists. |
| Automation > Tasks | Tasks marked Retrying | An attempt failed (usually the network was not back yet) and Graphile will retry with backoff. |
| Telegram notification | `sync_stale`: "Sales monitoring is behind" | Sent once per account and episode, to the notification chat, if enabled. Not sent for a provider delay. |
| Settings > Status | Telegram state `backoff` or `stale` for a while | The poller is recovering. `stale` does not raise the banner. |

A stale or long-running state that does **not** clear within a few minutes of the Mac being awake and online is a fault: go to [troubleshooting.md](troubleshooting.md).

## Network changes

- The app listens on `127.0.0.1` only, and `BETTER_AUTH_URL` is `http://127.0.0.1:8088`. Changing Wi-Fi, a VPN or an IP address does not change the app's address. It also means **nothing else on the network can reach it**: reaching it from a phone or another computer is not set up (TLS and hostnames are open decision #69). Caddy answers 421 for any Host other than `127.0.0.1`.
- Outbound traffic: the worker (Telegram, and marketplaces once adapters exist) uses the `edge` network. A dropped connection is handled by backoff: Telegram 1 s doubling to 60 s, a 429 honours `retry_after`, a marketplace rate limit or outage becomes a provider wait (10 s to 1 h, escalating, with jitter). No job fails permanently because the network was away for a while; a notification that could not be sent is retried up to 6 attempts and then marked "Not sent", which you can resend from Automation > Alerts.
- If, after a network change or a long sleep, containers cannot reach the internet but the Mac can, restarting Docker Desktop is the usual remedy. **Unverified here.**
- Keep the Mac on a stable network and avoid a VPN that blocks `api.telegram.org`; if Telegram becomes unreachable the state goes to backoff and photos sent in that period wait on Telegram's side for at most 24 hours.

## Disk, mounts and FileVault

- Postgres data and photos live in Docker volumes inside Docker Desktop's VM, not in the repository. Free space inside the VM is Docker Desktop's setting (unverified how to size it).
- The backup repository defaults to `~/marketplace-backups/restic` on the Mac's disk. `backup.sh init` probes that the container user can write it. **Putting it on an external or network disk is unverified** (bind mounts through Docker Desktop and mounts after reboot were never tested; hard links are required for `STORAGE_ROOT` only, but ownership mapping matters for the repository).
- A backup on the same disk as the data does not survive that disk. Configure the off-site copy (`docs/backup.md`, *Off-site copy*).

## Checklist after any unplanned restart

1. Docker Desktop is running; `pnpm stack:up` (it is safe if the stack is already up).
2. `GET http://127.0.0.1:8088/api/health` answers ok; Settings > Status shows worker and Telegram running.
3. Automation > Status: attention items clear within a few minutes; no failed tasks you did not expect.
4. Run `pnpm backup:run` if the last backup is old.
