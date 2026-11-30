// The FIXTURE provider (task C04): deterministic, offline, no network, no key. It is the only provider in the registry. It never invents a
// fact: it answers from the seller title it is given (keywords are words of the title) and says `null` for everything else, which is what
// a careful model does with unknown values. Tests script other behaviours (invalid output, errors, slowness) through `behaviour`.
import { AiProviderError, type AiProvider, type AiProviderResponse, type AiRequest } from './provider.ts'

export const FIXTURE_PROVIDER_ID = 'fixture'
export const FIXTURE_MODEL = 'fixture-1'
const BASE_COST_MICROS = 1_000n
const IMAGE_COST_MICROS = 250n

export type FixtureBehaviour = (request: AiRequest, options: { signal: AbortSignal }) => Promise<AiProviderResponse> | AiProviderResponse

const titleOf = (request: AiRequest): string => /<seller_title>\n([\s\S]*?)\n<\/seller_title>/.exec(request.user)?.[1] ?? ''

/** The default answer: no guesses. */
export function fixtureAnswer(request: AiRequest, currency: string): AiProviderResponse {
  const title = titleOf(request)
  const words = [...new Set(title.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3 && w !== 'none'))].slice(0, 8)
  const output = {
    title: null, description: null, category: null, condition: null,
    keywords: words.length > 0 ? words : null,
    attributes: {},
    defects: [],
    verificationItems: ['Check the item against the photos before listing'],
    uncertainty: { title: 'Fixture provider: nothing is inferred from the photos.', description: 'Fixture provider: nothing is inferred from the photos.' },
  }
  return {
    output, rawResponse: { fixture: true, output },
    usage: { inputTokens: 100 + 50 * request.images.length, outputTokens: 60 },
    costMicros: BASE_COST_MICROS + IMAGE_COST_MICROS * BigInt(request.images.length), costCurrency: currency,
  }
}

export function createFixtureProvider(options: { currency: string; behaviour?: FixtureBehaviour; model?: string; id?: string }): AiProvider {
  return {
    id: options.id ?? FIXTURE_PROVIDER_ID,
    model: options.model ?? FIXTURE_MODEL,
    currency: options.currency,
    estimateMaxCostMicros: ({ imageCount }) => BASE_COST_MICROS + IMAGE_COST_MICROS * BigInt(imageCount),
    async generate(request, { signal }) {
      if (signal.aborted) throw new AiProviderError('timeout')
      return options.behaviour ? options.behaviour(request, { signal }) : fixtureAnswer(request, options.currency)
    },
  }
}
