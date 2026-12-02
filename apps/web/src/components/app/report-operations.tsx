import { Activity } from '@untitledui/icons'
import { formatCount } from '@/lib/format'
import { jobTypeLabel } from '@/lib/automation-messages'
import { generationStatusText, jobStatusText } from '@/lib/report-messages'
import { microsText } from '@/lib/reports'
import type { ReportDto } from '@/server/reports-dto'
import { BarList, DataTable, MetricSection, Td, Th } from './report-parts'
import { EmptyState } from './states'

export function OperationsReport({ report }: { report: ReportDto }) {
  const m = report.metrics['operations.automation']
  const data = m?.rows[0]
  if (!m || !data) return <EmptyState title="This report did not include the automation figures">Run it again.</EmptyState>
  const { jobs, ai } = data
  const empty = jobs.byStatus.length === 0 && ai.generations.length === 0
  return (
    <MetricSection metric="operations.automation" description="Background tasks and AI generations created in the period, and what the AI cost where a cost was recorded.">
      {empty ? <EmptyState icon={Activity} title="No background work in this period">No task or AI generation was created in these dates.</EmptyState> : (
        <>
          <BarList title="Tasks by status" items={jobs.byStatus.map((s) => ({ key: s.status, label: jobStatusText(s.status), value: String(s.count), text: formatCount(s.count), negative: false }))} />
          <DataTable label="Tasks by type" caption="Tasks created in the period by type, with how many failed" minWidth="min-w-[28rem]" head={<><Th>Task</Th><Th right>Created</Th><Th right>Failed</Th></>}>
            {jobs.byType.length === 0 ? <tr><td colSpan={3} className="px-4 py-3 text-tertiary">No tasks.</td></tr> : jobs.byType.map((t) => (
              <tr key={t.jobType}><Td rowHeader>{jobTypeLabel(t.jobType)}</Td><Td right>{formatCount(t.total)}</Td><Td right>{formatCount(t.failed)}</Td></tr>
            ))}
          </DataTable>
          <h3 className="text-sm font-semibold text-secondary">AI generations</h3>
          <DataTable label="AI generations and cost" caption="AI generations by status, and the recorded cost per currency" minWidth="min-w-[32rem]" head={<><Th>Status</Th><Th right>Generations</Th></>}>
            {ai.generations.length === 0 ? <tr><td colSpan={2} className="px-4 py-3 text-tertiary">No generations in this period.</td></tr> : ai.generations.map((g) => (
              <tr key={g.status}><Td rowHeader>{generationStatusText(g.status)}</Td><Td right>{formatCount(g.count)}</Td></tr>
            ))}
          </DataTable>
          <div className="space-y-1.5" data-ai-cost>
            <h3 className="text-sm font-semibold text-secondary">AI cost, recorded</h3>
            {ai.cost.length === 0 && ai.unknownCostGenerations === 0 ? <p className="text-sm text-tertiary">No cost recorded: no generation succeeded in this period.</p> : null}
            {ai.cost.map((c) => (
              <p key={c.currency} className="text-sm text-secondary tabular-nums">
                <span className="font-semibold text-primary">{microsText(c.micros, c.currency)}</span>
                {c.status !== 'known' && <span className="text-tertiary"> Incomplete: {formatCount(ai.unknownCostGenerations)} succeeded {ai.unknownCostGenerations === 1 ? 'generation has' : 'generations have'} no recorded cost, so the real total is higher.</span>}
              </p>
            ))}
            {ai.cost.length === 0 && ai.unknownCostGenerations > 0 && <p className="text-sm text-secondary"><span className="font-semibold italic text-tertiary">Unknown.</span> {formatCount(ai.unknownCostGenerations)} succeeded {ai.unknownCostGenerations === 1 ? 'generation has' : 'generations have'} no recorded cost.</p>}
          </div>
        </>
      )}
    </MetricSection>
  )
}
