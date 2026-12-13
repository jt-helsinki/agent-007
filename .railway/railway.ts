// Railway project configuration (task H08, docs/operations/railway.md). NOT APPLIED: `railway config plan` only. Secrets are never written here;
// every value the owner must supply is `preserve()` (kept as set in Railway). Railway cannot pick a Docker build target, so each service has its own
// Dockerfile under infrastructure/docker. Files live in a bucket (STORAGE_DRIVER=s3, decision #145), so no volume is shared between web and worker.
// The services have NO `source`: Railway's own GitHub auto-deploy is off, and .github/workflows/deploy.yml uploads and deploys them (task H09, decision #147).
// The public domain of `web` is generated in Railway (or added by hand): a generated domain is not written to source.
import { bucket, defineRailway, postgres, preserve, project, service } from "railway/iac";

export default defineRailway(() => {
  const db = postgres("postgres");
  const files = bucket("files", { region: "sjc" }); // matches the project's us-west2 region

  // One-shot: applies migrations with the OWNER url and creates the least-privilege app role. Redeploy it before web and worker after a schema change.
  const migrate = service("migrate", {
    build: { builder: "DOCKERFILE", dockerfilePath: "infrastructure/docker/migrate.Dockerfile", watchPatterns: ["packages/db/**", "infrastructure/docker/migrate.Dockerfile"] },
    deploy: { restartPolicyType: "NEVER" },
    env: {
      DATABASE_URL: db.env.DATABASE_URL,
      APP_DB_PASSWORD: preserve(),
    },
  });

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

  // Private: no domain, outbound only. EXACTLY ONE replica: it takes a database lock and refuses to start beside another.
  const worker = service("worker", {
    build: { builder: "DOCKERFILE", dockerfilePath: "infrastructure/docker/worker.Dockerfile" },
    replicas: 1,
    env: {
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

  return project("marketplace-manager", { resources: [db, files, migrate, web, worker] });
});
