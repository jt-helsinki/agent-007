// Railway project configuration (task H08, docs/operations/railway.md). NOT APPLIED: `railway config plan` only. Secrets are never written here;
// every value the owner must supply is `preserve()` (kept as set in Railway). Railway cannot pick a Docker build target, so each service has its own
// Dockerfile under infrastructure/docker (web.Dockerfile ends in `web`, worker.Dockerfile in `worker`). Files live in a bucket (STORAGE_DRIVER=s3, decision #145), so no volume is shared between web and worker.
// The services have NO `source`: Railway's own GitHub auto-deploy is off, and .github/workflows/deploy.yml uploads and deploys them (task H09, decision #147).
// The public domain of `web` is generated in Railway (or added by hand): a generated domain is not written to source.
import { bucket, defineRailway, postgres, preserve, project, service } from "railway/iac";

export default defineRailway(() => {
  const db = postgres("postgres");
  // A bucket's region cannot change after creation, so this is a new bucket (the first one, `files`, was created in sjc and was empty).
  const files = bucket("media", { region: "ams" }); // Amsterdam: next to the database and services (europe-west4)

  // Internet-facing: the only service that gets a domain. No worker secrets (Telegram, AI) here.
  const web = service("web", {
    build: { builder: "DOCKERFILE", dockerfilePath: "infrastructure/docker/web.Dockerfile" },
    healthcheck: "/api/health",
    replicas: 1,
    env: {
      DATABASE_URL: preserve(), // the application role (marketplace_app), not the owner
      BETTER_AUTH_SECRET: preserve(),
      BETTER_AUTH_URL: preserve(), // the public https origin of this service
      MARKETPLACE_CREDENTIAL_KEYS: preserve(),
      STORAGE_DRIVER: "s3",
      S3_BUCKET: preserve(),
      S3_ENDPOINT: preserve(),
      S3_REGION: preserve(),
      S3_ACCESS_KEY_ID: preserve(),
      S3_SECRET_ACCESS_KEY: preserve(),
    },
  });

  // Private: no domain, outbound only. EXACTLY ONE replica: it takes a database lock (and waits up to WORKER_LOCK_WAIT_MS for it) before it works.
  // MIGRATIONS (task H10, decision #152): this service's pre-deploy command runs the bundled migration runner BEFORE the new version goes live; a failed
  // migration stops the deploy. It needs the database OWNER url, which only this private service gets (MIGRATION_DATABASE_URL); web never receives it.
  const worker = service("worker", {
    build: { builder: "DOCKERFILE", dockerfilePath: "infrastructure/docker/worker.Dockerfile" },
    preDeploy: "node /app/dist/migrate.js --ensure-app-role",
    deploy: { preDeployTimeoutSeconds: 600 }, // Railway sets no limit by default: a migration stuck on a database lock would hold the deploy forever
    replicas: 1,
    env: {
      MIGRATION_DATABASE_URL: db.env.DATABASE_URL, // the Railway Postgres owner url (private network)
      APP_DB_PASSWORD: preserve(), // the password the migration sets on the application role; must differ from the owner password
      RAILWAY_DEPLOYMENT_DRAINING_SECONDS: "30", // Railway's default is 0: the old worker would get SIGTERM then SIGKILL at once. 30 s covers its graceful shutdown (up to 20 s)
      DATABASE_URL: preserve(), // the application role
      MARKETPLACE_CREDENTIAL_KEYS: preserve(),
      APP_URL: preserve(), // the same https origin as web's BETTER_AUTH_URL
      STORAGE_DRIVER: "s3",
      S3_BUCKET: preserve(),
      S3_ENDPOINT: preserve(),
      S3_REGION: preserve(),
      S3_ACCESS_KEY_ID: preserve(),
      S3_SECRET_ACCESS_KEY: preserve(),
      TELEGRAM_BOT_TOKEN: preserve(),
      TELEGRAM_ALLOWED_USER_IDS: preserve(),
      AI_PROVIDER: preserve(),
      AI_MONTHLY_BUDGET_MICROS: preserve(),
      AI_BUDGET_CURRENCY: preserve(),
    },
  });

  return project("marketplace-manager", { resources: [db, files, web, worker] });
});
