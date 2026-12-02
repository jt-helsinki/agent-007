import { getAutomationOverview, getCorrelation, getJobDetail, listAlerts, listFailedFiles, listJobs, resendAlert, retryFailedFile, retryJob, runRepair } from '../server/automation'
import type { AutomationApi } from './automation-api'

/** The real wiring: each function is a TanStack Start server function (requireAuth + requireWorkspace on the server). */
export const browserAutomationApi: AutomationApi = {
  overview: () => getAutomationOverview(),
  jobs: (data) => listJobs({ data }),
  job: (jobId) => getJobDetail({ data: { jobId } }),
  correlation: (correlationId) => getCorrelation({ data: { correlationId } }),
  alerts: (data) => listAlerts({ data }),
  failedFiles: () => listFailedFiles(),
  retryJob: (jobId) => retryJob({ data: { jobId } }),
  resendAlert: (notificationId) => resendAlert({ data: { notificationId } }),
  retryFile: (fileId) => retryFailedFile({ data: { fileId } }),
  repair: (kind) => runRepair({ data: { kind } }),
}
