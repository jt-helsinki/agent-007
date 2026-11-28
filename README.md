# Marketplace Manager (repo: agent-007)

A single-seller inventory, marketplace-listing, sales and reporting workspace for eBay and Etsy, with Telegram photo capture. Work is at the start of phase P0: the web app is a stack spike (task F01), and most of the product is not built yet.

## Run it

Needs Node 26 LTS (the verified line), pnpm 12 and Docker.

```bash
pnpm install
cp apps/web/.env.example apps/web/.env   # then set BETTER_AUTH_SECRET (empty in the example; below)
pnpm db:up                               # PostgreSQL 17 in Docker on localhost:5433
pnpm db:migrate
pnpm dev                                 # http://localhost:3000
pnpm test                                # integration tests against the Docker database
pnpm smoke                               # production build, run as a real Node server
```

### First run: create the owner

`apps/web/.env` needs `BETTER_AUTH_SECRET` (at least 32 characters, for example `openssl rand -base64 48`; keep it out of git and never reuse it for anything else) and `BETTER_AUTH_URL` (the public origin, `http://localhost:3000` locally). The app refuses to start auth without them. After `pnpm db:migrate` and `pnpm dev`, open `/setup` once and create the owner (email, name, password of 15 to 128 characters, not a very common one). `/setup` then disappears (it redirects to `/login`) and there is no public sign-up. **First-run window (decision #75): whoever reaches `/setup` first becomes the owner, so do not expose the app to a network before you have completed setup.** `HOST=127.0.0.1` (in `.env.example`) keeps first runs on loopback until the owner exists; change it only afterwards, behind the reverse proxy. If the owner is lost, recovery is an operator action on the database, not a web page.

## Where things are

- Specs: `docs/requirements.md`, `docs/architecture.md`, `docs/product-design.md`, `docs/implementation-plan.md`; provider findings in `docs/feasibility.md`.
- Working rules for people and agents: `AGENTS.md` and `CLAUDE.md`.
- Tasks, phases and decisions: GitHub Issues and Milestones, shown on the Kanban board at https://github.com/users/jt-helsinki/projects/1. How to use it: `docs/agentic-kit.md`.
- Agent workflow (`/x-supervised`, `/x-milestone`, `/x-autonomous`): `.claude/workflows/WORKFLOW_POLICY.md`.
- Third-party notices: `THIRD_PARTY_NOTICES.md`.
