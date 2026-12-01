import { describe, it } from 'vitest'
import { ledgerContractHarness } from '../src/mock/index.ts'
import { runAdapterContractSuite } from '../src/suite/index.ts'

runAdapterContractSuite({ describe, it }, ledgerContractHarness())
