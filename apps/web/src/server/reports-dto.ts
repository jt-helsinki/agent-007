// The report as it crosses the wire (task RPT02). `Wire<T>` is the exact type of `toWire(value)` from the domain package: every bigint becomes a decimal STRING (a Money is
// `{ minor: "1234", currency }`, a figure's `amountMinor` is a string or null), every Date an ISO string, nothing is rounded. The shape is the contract RPT01 defined; this
// file adds no field and no computation, so a number on screen is the number the SQL produced.
import { toWire } from '@marketplace/domain'
import type { ReportRun } from '@marketplace/db'

export type Wire<T> = T extends bigint ? string : T extends Date ? string : T extends readonly (infer U)[] ? Wire<U>[] : T extends object ? { -readonly [K in keyof T]: Wire<T[K]> } : T

export type ReportDto = Wire<ReportRun>

export const toReportDto = (run: ReportRun): ReportDto => toWire(run) as ReportDto
