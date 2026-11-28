# Marketplace Manager (repo: agent-007)

A single-seller inventory, marketplace-listing, sales and reporting workspace for eBay and Etsy, with Telegram photo capture. Work is at the start of phase P0: the web app is a stack spike (task F01), and most of the product is not built yet.

## Run it

Needs Node 26 LTS (the verified line), pnpm 12 and Docker.

```bash
pnpm install
cp apps/web/.env.example apps/web/.env   # development defaults, not secrets
pnpm db:up                               # PostgreSQL 17 in Docker on localhost:5433
pnpm db:migrate
pnpm dev                                 # http://localhost:3000
pnpm test                                # integration tests against the Docker database
pnpm smoke                               # production build, run as a real Node server
```

## Where things are

- Specs: `docs/requirements.md`, `docs/architecture.md`, `docs/product-design.md`, `docs/implementation-plan.md`; provider findings in `docs/feasibility.md`.
- Working rules for people and agents: `AGENTS.md` and `CLAUDE.md`.
- Tasks, phases and decisions: GitHub Issues and Milestones, shown on the Kanban board at https://github.com/users/jt-helsinki/projects/1. How to use it: `docs/agentic-kit.md`.
- Agent workflow (`/x-supervised`, `/x-milestone`, `/x-autonomous`): `.claude/workflows/WORKFLOW_POLICY.md`.
- Third-party notices: `THIRD_PARTY_NOTICES.md`.
