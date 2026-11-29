// Child process of the memory test: derives one file through the thread deriver and prints the PEAK resident set size of this process
// (thread included) in MiB.
import { readFileSync } from 'node:fs'
import { createThreadDeriver } from '../src/media/derive-pool.ts'

const result = await createThreadDeriver({ timeoutMs: 120_000 })(readFileSync(process.argv[2]!))
console.log(JSON.stringify({ variants: result.variants.length, peakMiB: Math.round(process.resourceUsage().maxRSS / 1024) }))
