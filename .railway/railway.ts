// Railway project configuration (task H08, docs/operations/railway.md). NOT APPLIED: `railway config plan` only. Secrets are never written here;
// every value the owner must supply is `preserve()` (kept as set in Railway). Railway cannot pick a Docker build target, so each service has its own
// Dockerfile under infrastructure/docker (web.Dockerfile ends in `web`, worker.Dockerfile in `worker`). Files live in a bucket (STORAGE_DRIVER=s3, decision #145), so no volume is shared between web and worker.
// The services have NO `source`: Railway's own GitHub auto-deploy is off, and .github/workflows/deploy.yml uploads and deploys them (task H09, decision #147).
// The public domain of `web` is generated in Railway (or added by hand): a generated domain is not written to source.
import { bucket, defineRailway, postgres, preserve, project, service } from "railway/iac";

export default defineRailway(() => {
  const db = postgres("postgres");
  const files = bucket("files", { region: "sjc" }); // matches the project's us-west2 region

  // Internet-facing: the only service that gets a domain. No worker secrets (Telegram, AI) here.
  const web = service("web", {
    build: { builder: "DOCKERFILE", dockerfilePath: "infrastructure/docker/web.Dockerfile" },
    healthcheck: "/api/health",
    replicas: 1,
    env: {
      DATABASE_URL: preserve(), // the application role (marketplace_app), not the owner
      CLERK_SECRET_KEY: preserve(), // the Clerk instance's secret key (sk_...): set by hand, never in this file
      VITE_CLERK_PUBLISHABLE_KEY: preserve(), // pk_...: public, but ALSO a Docker build argument (Railway passes service variables to the build)
      APP_URL: preserve(), // the public https origin of this service
      MARKETPLACE_CREDENTIAL_KEYS: preserve(),
      ETSY_API_KEY: preserve(), // task E04a: both Etsy variables or neither (empty = Etsy not offered); web exchanges the sign-in code, the worker calls the API
      ETSY_SHARED_SECRET: preserve(),
      EBAY_SANDBOX_CLIENT_ID: preserve(), // task E02: eBay keyset of an environment, all three or none (empty = not offered); web exchanges the sign-in code, the worker calls the API
      EBAY_SANDBOX_CLIENT_SECRET: preserve(),
      EBAY_SANDBOX_RUNAME: preserve(),
      EBAY_PRODUCTION_CLIENT_ID: preserve(), // leave EBAY_PRODUCTION_* empty until task E05: the keyset is refused in code (the worker would not start)
      EBAY_PRODUCTION_CLIENT_SECRET: preserve(),
      EBAY_PRODUCTION_RUNAME: preserve(),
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
      ETSY_API_KEY: preserve(), // task E04a: both Etsy variables or neither (empty = Etsy not offered); web exchanges the sign-in code, the worker calls the API
      ETSY_SHARED_SECRET: preserve(),
      EBAY_SANDBOX_CLIENT_ID: preserve(), // task E02: eBay keyset of an environment, all three or none (empty = not offered); web exchanges the sign-in code, the worker calls the API
      EBAY_SANDBOX_CLIENT_SECRET: preserve(),
      EBAY_SANDBOX_RUNAME: preserve(),
      EBAY_PRODUCTION_CLIENT_ID: preserve(), // leave EBAY_PRODUCTION_* empty until task E05: the keyset is refused in code (the worker would not start)
      EBAY_PRODUCTION_CLIENT_SECRET: preserve(),
      EBAY_PRODUCTION_RUNAME: preserve(),
      APP_URL: preserve(), // the same https origin as web's APP_URL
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
