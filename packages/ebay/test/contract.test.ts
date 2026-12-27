import { describe, it } from 'vitest'
import { runAdapterContractSuite } from '@marketplace/integrations/suite'
import { harness } from './support.ts'

runAdapterContractSuite({ describe, it }, harness)
