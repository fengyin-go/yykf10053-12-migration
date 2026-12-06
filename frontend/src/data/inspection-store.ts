/**
 * 车检交换与补给核对的本地持久化。
 *
 * 数据落在 localStorage 三个独立键下，旧版应用完全不读这些键；
 * 同时把车检记录镜像进既有 gear 表、把核对结果回写到既有 supply 表，
 * 切回旧版后后续操作仍能看到同一份车辆清单与领料回执。
 *
 * 没有 localStorage（Node 测试 / SSR）时退化为内存存储，行为一致。
 */
import { baseRecordId, fileFingerprint } from '@/domain/inspection-io'
import type { InspectionFormat, ParsedInspectionRow, StoredInspectionLite } from '@/domain/inspection-io'
import type { EntryRow } from './types'

const INSPECTIONS_KEY = 'rescue-logger:inspections'
const RECEIPTS_KEY = 'rescue-logger:receipts'
const HISTORY_KEY = 'rescue-logger:import-history'

export interface StoredInspection extends StoredInspectionLite {
  fuel: string
  lead: string
  note: string
  /** 同车同日迟到的另一份表并入本记录时，留存其来源与原值 */
  mergedFrom: { format: InspectionFormat; sourceFile: string; mileage: string; importedAt: string }[]
}

export interface ReceiptLink {
  receiptNo: string
  supplyId: number
  supplyNo: string
  inspectionRecordId: string
  vehicleNo: string
  inspectDate: string
  sourceFile: string
  format: InspectionFormat
  linkedAt: string
  independent: boolean
}

export type ImportStatus = '成功' | '失败' | '跳过'

export interface ImportHistoryEntry {
  sequence: number
  fileName: string
  format: InspectionFormat
  status: ImportStatus
  fingerprint: string
  recordCount: number
  reason: string
  importedAt: string
}

const memory: Record<string, string> = {}

function storage(): Storage | null {
  if (typeof window !== 'undefined' && window.localStorage) return window.localStorage
  return null
}

function readKey<T>(key: string, fallback: T): T {
  const raw = storage()?.getItem(key) ?? memory[key]
  if (raw === undefined) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function writeKey(key: string, value: unknown): void {
  const text = JSON.stringify(value)
  if (storage()) storage()!.setItem(key, text)
  else memory[key] = text
}

export function listInspections(): StoredInspection[] {
  return readKey<StoredInspection[]>(INSPECTIONS_KEY, [])
}

export function saveInspections(rows: StoredInspection[]): void {
  writeKey(INSPECTIONS_KEY, rows)
}

export function listReceiptLinks(): ReceiptLink[] {
  return readKey<ReceiptLink[]>(RECEIPTS_KEY, [])
}

export function saveReceiptLinks(rows: ReceiptLink[]): void {
  writeKey(RECEIPTS_KEY, rows)
}

export function listImportHistory(): ImportHistoryEntry[] {
  return readKey<ImportHistoryEntry[]>(HISTORY_KEY, [])
}

export function saveImportHistory(rows: ImportHistoryEntry[]): void {
  writeKey(HISTORY_KEY, rows)
}

export function resetInspectionData(): void {
  saveInspections([])
  saveReceiptLinks([])
  saveImportHistory([])
}

export function nextImportSequence(): number {
  return listImportHistory().reduce((max, item) => Math.max(max, item.sequence), 0) + 1
}

export function hasFingerprint(fingerprint: string): boolean {
  return listImportHistory().some((item) => item.fingerprint === fingerprint && item.status === '成功')
}

export function fingerprintOf(text: string): string {
  return fileFingerprint(text)
}

/**
 * 落地一条导入的车检记录。
 * - 同车同日已存在：并入既有记录（保留两版原值与文件来源），不新增第二次车检。
 * - asIndependent：明确属于另一次独立车检，用独立编号各存一份，可各办领料。
 */
export function upsertInspection(
  row: ParsedInspectionRow,
  meta: { format: InspectionFormat; sourceFile: string; importedAt: string; asIndependent: boolean },
): { inspection: StoredInspection; created: boolean; merged: boolean } {
  const rows = listInspections()
  const identity = `${row.vehicleNo.trim()}|${row.inspectDate.trim()}`
  const sameIdentity = rows.filter(
    (item) => `${item.vehicleNo}|${item.inspectDate}` === identity,
  )
  const existing = sameIdentity[0]

  if (existing && !meta.asIndependent) {
    const alreadyMerged = existing.mergedFrom.some((item) => item.sourceFile === meta.sourceFile)
    if (!alreadyMerged) {
      existing.mergedFrom.push({
        format: meta.format,
        sourceFile: meta.sourceFile,
        mileage: row.mileage,
        importedAt: meta.importedAt,
      })
    }
    saveInspections(rows)
    return { inspection: existing, created: false, merged: true }
  }

  const sequence = sameIdentity.length + 1
  const recordId =
    sequence === 1
      ? baseRecordId(row.vehicleNo, row.inspectDate)
      : `${baseRecordId(row.vehicleNo, row.inspectDate)}-${sequence}`
  const inspection: StoredInspection = {
    recordId,
    sequence,
    vehicleNo: row.vehicleNo.trim(),
    inspectDate: row.inspectDate.trim(),
    mileage: row.mileage,
    fuel: row.fuel,
    lead: row.lead,
    note: row.note,
    format: meta.format,
    sourceFile: meta.sourceFile,
    importedAt: meta.importedAt,
    mergedFrom: [],
  }
  rows.push(inspection)
  saveInspections(rows)
  return { inspection, created: true, merged: false }
}

/** 镜像进旧版 gear 表：旧版应用 / 切回旧版后仍能按车辆编号、日期、里程原值核对。 */
export function mirrorToGear(
  gearRows: EntryRow[],
  inspection: StoredInspection,
): { rows: EntryRow[]; gearId: number } {
  const rows = [...gearRows]
  const nextId = Math.max(0, ...rows.map((row) => Number(row.id) || 0)) + 1
  const gearId = nextId
  const entry: EntryRow = {
    id: gearId,
    status: '待确认',
    pending: true,
    abnormal: false,
    车辆编号: inspection.vehicleNo,
    检查日期: inspection.inspectDate,
    燃油余量: inspection.fuel,
    里程读数: inspection.mileage,
    负责人: inspection.lead,
    附注: `车检交换导入｜${inspection.format}｜${inspection.sourceFile}｜${inspection.recordId}`,
    车检记录编号: inspection.recordId,
    交换格式: inspection.format,
    来源文件: inspection.sourceFile,
  }
  rows.push(entry)
  return { rows, gearId }
}

/** 核对结果回写到装备消耗待办：带上车检与凭据，旧版读到的仍是普通 supply 行。 */
export function annotateSupplyRow(
  row: EntryRow,
  params: { inspection: StoredInspection; receiptNo: string; independent: boolean; linkedAt: string },
): EntryRow {
  const { inspection, receiptNo, independent, linkedAt } = params
  return {
    ...row,
    pending: false,
    车检记录编号: inspection.recordId,
    车检来源文件: inspection.sourceFile,
    车检格式: inspection.format,
    补给凭据编号: receiptNo,
    车检核对结果: independent ? '已关联独立车检' : '已关联车检',
    车检核对时间: linkedAt,
    附注:
      (row.附注 ? `${String(row.附注)}｜` : '') +
      `车检核对：${inspection.recordId}（${inspection.format}/${inspection.sourceFile}）凭据 ${receiptNo}`,
  }
}
