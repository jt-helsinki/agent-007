import { defineConfig, loadEnv } from 'vite'
import { tanstackStart } from '@tanstack/react-start/plugin/vite'
import { nitro } from 'nitro/vite'
import viteReact from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { BASELINE_SECURITY_HEADERS } from './src/server/security-headers'

export default defineConfig(({ mode }) => {
  // Server code reads process.env; make apps/web/.env visible to it in dev and build.
  // Production containers receive their environment from the runtime, not from this file.
  for (const [key, value] of Object.entries(loadEnv(mode, process.cwd(), ''))) {
    process.env[key] ??= value
  }
  return {
    server: { port: 3000 },
    resolve: { tsconfigPaths: true },
    // The react plugin goes after Start (TanStack Start requirement).
    plugins: [
      tailwindcss(),
      tanstackStart(),
      // The codecs of @marketplace/storage/derive read their .wasm files from the installed packages at run time
      // (createRequire + readFile), so the packages must exist next to the server bundle: the web image copies only .output.
      nitro({
        traceDeps: ['@jsquash/jpeg*', '@jsquash/png*', '@jsquash/webp*'],
        // Static files are served before Start's request middleware (src/start.ts), so they get the baseline headers here. Only static paths:
        // a rule on every path would run before the file routes and override their own, stricter headers.
        routeRules: {
          '/assets/**': { headers: { ...BASELINE_SECURITY_HEADERS } },
          '/robots.txt': { headers: { ...BASELINE_SECURITY_HEADERS } },
        },
      }),
      viteReact(),
    ],
  }
})
