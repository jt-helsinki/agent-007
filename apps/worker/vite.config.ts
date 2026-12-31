import { defineConfig } from 'vite'

// Bundles the worker into ONE Node ES module, dist/index.js (task I04, image layout decision).
//
// Why: @marketplace/db and @marketplace/domain are raw TypeScript workspace packages. `pnpm deploy --prod` copies them under
// node_modules, where Node refuses to strip types ("ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING"), so the F03 way of running
// `node src/index.ts` cannot work once the worker imports them. Bundling inlines the two workspace packages (devDependencies of
// this package: build-time only) and keeps every real npm dependency external, so the image still installs them with the lockfile
// and pnpm's supply-chain policy. No new dependency: this is the Vite already used by web and packages/db.
// Dependencies imported by the bundled workspace code (drizzle-orm) are declared in this package's own dependencies so the
// deployed tree can resolve them.
export default defineConfig({
  build: {
    // Four entries: the process, the derivation thread it spawns (src/media/derive-pool.ts starts dist/derive-thread.js), the database migration
    // runner (task H10): dist/migrate.js is the Railway worker's pre-deploy command; it reads the drizzle SQL folder from ../drizzle (copied into the image),
    // and the recovery commands (task H03): dist/recovery.js, run by scripts/recovery.sh in a one-off container.
    ssr: true,
    outDir: 'dist',
    emptyOutDir: true,
    target: 'node26',
    minify: false, // readable stack traces in the container logs
    sourcemap: false,
    rollupOptions: {
      input: { index: 'src/index.ts', 'derive-thread': 'src/media/derive-thread.ts', migrate: '../../packages/db/src/migrate.ts', recovery: 'src/recovery/cli.ts' },
      output: { format: 'es', entryFileNames: '[name].js' },
    },
  },
  ssr: {
    noExternal: [/^@marketplace\//],
  },
})
