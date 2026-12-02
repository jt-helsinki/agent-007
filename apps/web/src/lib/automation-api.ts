// The server functions the automation screens call, as one injectable object (type only; no server import here, so DOM tests run the real components against a fake).
// The browser wiring is `automation-api.browser.ts`.
import type { z } from 'zod'
import type {
  AlertListDto, AutomationOverviewDto, CorrelationDto, FailedFileDto, JobDetailDto, JobListDto, RepairResultDto, ResendAlertResultDto, RetryFileResultDto, RetryJobResultDto,
} from '@/server/automation-dto'
import type { listAlertsInput, listJobsInput, repairInput } from '@/server/automation-schemas'

export type AutomationApi = {
  overview: () => Promise<AutomationOverviewDto>
  jobs: (input: z.input<typeof listJobsInput>) => Promise<JobListDto>
  job: (jobId: string) => Promise<JobDetailDto>
  correlation: (correlationId: string) => Promise<CorrelationDto>
  alerts: (input: z.input<typeof listAlertsInput>) => Promise<AlertListDto>
  failedFiles: () => Promise<FailedFileDto[]>
  retryJob: (jobId: string) => Promise<RetryJobResultDto>
  resendAlert: (notificationId: string) => Promise<ResendAlertResultDto>
  retryFile: (fileId: string) => Promise<RetryFileResultDto>
  repair: (kind: z.input<typeof repairInput>['kind']) => Promise<RepairResultDto>
}
