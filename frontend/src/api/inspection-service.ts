/**
 * 车检交换 / 补给核对的应用服务：编排解析、持久化、gear 镜像与 supply 回写。
 * 视图层只调这里，不直接碰 localStorage。
 */
import { listRows, saveRows } from '@/data/local-store'
import {
  annotateSupplyRow,
  fingerprintOf,
  hasFingerprint,
  listImportHistory,
  listInspections,
  listReceiptLinks,
  mirrorToGear,
  nextImportSequence,
  resetInspectionData,
  saveImportHistory,
  saveReceiptLinks,
  upsertInspection,
  type ImportHistoryEntry,
  type ReceiptLink,
  type StoredInspection,
} from '@/data/inspection-store'
import type { EntryRow } from '@/data/types'
import {
  buildV2Package,
  decideReconcile,
  detectFormat,
  parseLegacyCsv,
  parseV2Package,
  type ParsedInspectionRow,
  type ReconcileInput,
  type V2Package,
  type V2Receipt,
} from '@/domain/inspection-io'

export interface ImportedFile {
  name: string
  text: string
}

export interface ImportResult {
  ok: boolean
  sequence: number
  fileName: string
  format: string
  status: ImportHistoryEntry['status']
  recordCount: number
  message: string
  duplicate: boolean
}

export interface LegacyGearCheck {
  fileName: string
  legacyRows: { vehicleNo: string; inspectDate: string; mileage: string }[]
  matches: { vehicleNo: string; inspectDate: string; mileage: string; legacyCount: number }[]
}

/** 新格式上线前校验旧机环境留存的车辆清单（只读 gear 表原值）。 */
export function checkLegacyGearList(file: ImportedFile): LegacyGearCheck {
  const parsed = parseLegacyCsv(file.text, file.name)
  const gearRows = listRows('gear')
  const matches = parsed
    .map((row) => {
      const legacyCount = gearRows.filter(
        (gear) =>
          String(gear['车辆编号'] ?? '') === row.vehicleNo &&
          String(gear['检查日期'] ?? '') === row.inspectDate,
      ).length
      return {
        vehicleNo: row.vehicleNo,
        inspectDate: row.inspectDate,
        mileage: row.mileage,
        legacyCount,
      }
    })
    .filter((item) => item.legacyCount > 0)
  return {
    fileName: file.name,
    legacyRows: parsed.map((row) => ({
      vehicleNo: row.vehicleNo,
      inspectDate: row.inspectDate,
      mileage: row.mileage,
    })),
    matches,
  }
}

function recordHistory(entry: Omit<ImportHistoryEntry, 'sequence' | 'importedAt'> & { sequence?: number }): ImportHistoryEntry {
  const history = listImportHistory()
  const full: ImportHistoryEntry = {
    sequence: entry.sequence ?? nextImportSequence(),
    fileName: entry.fileName,
    format: entry.format,
    status: entry.status,
    fingerprint: entry.fingerprint,
    recordCount: entry.recordCount,
    reason: entry.reason,
    importedAt: new Date().toISOString(),
  }
  history.push(full)
  saveImportHistory(history)
  return full
}

/**
 * 失败重试：复用失败记录的原编号重新导入。
 * 编号不变，历史里同时保留失败原因与重试结果，便于按原编号追溯。
 */
export function retryInspectionFile(
  sequence: number,
  file: ImportedFile,
  options: { asIndependent: boolean },
): ImportResult {
  const original = listImportHistory().find((item) => item.sequence === sequence)
  if (!original || original.status !== '失败') {
    return {
      ok: false,
      duplicate: false,
      sequence,
      fileName: file.name,
      format: detectFormat(file.name, file.text),
      status: '失败',
      recordCount: 0,
      message: `编号 ${sequence} 不是失败记录，无法按原编号重试`,
    }
  }
  return runImport(file, options, sequence)
}

/**
 * 导入车检文件。
 * - 文件选择器取消（没有文件）时不调用本函数，未选中的表不会产生任何状态变化。
 * - 同一文件重复导入直接跳过；解析失败整单记「失败」并保留编号，可按原编号重试。
 */
export function importInspectionFile(file: ImportedFile, options: { asIndependent: boolean }): ImportResult {
  return runImport(file, options)
}

function runImport(
  file: ImportedFile,
  options: { asIndependent: boolean },
  fixedSequence?: number,
): ImportResult {
  const format = detectFormat(file.name, file.text)
  const fingerprint = fingerprintOf(file.text)
  if (hasFingerprint(fingerprint)) {
    const entry = recordHistory({
      sequence: fixedSequence,
      fileName: file.name,
      format,
      status: '跳过',
      fingerprint,
      recordCount: 0,
      reason: '同一文件已成功导入过，跳过避免重复确认',
    })
    return {
      ok: true,
      duplicate: true,
      sequence: entry.sequence,
      fileName: file.name,
      format,
      status: '跳过',
      recordCount: 0,
      message: `文件「${file.name}」此前已导入，本次跳过（编号 ${entry.sequence}）`,
    }
  }

  let rows: ParsedInspectionRow[]
  let pkg: V2Package | null = null
  try {
    if (format === 'v2') {
      pkg = parseV2Package(file.text, file.name)
      rows = pkg.inspections
    } else {
      rows = parseLegacyCsv(file.text, file.name)
    }
  } catch (error) {
    const entry = recordHistory({
      sequence: fixedSequence,
      fileName: file.name,
      format,
      status: '失败',
      fingerprint,
      recordCount: 0,
      reason: error instanceof Error ? error.message : '解析失败',
    })
    return {
      ok: false,
      duplicate: false,
      sequence: entry.sequence,
      fileName: file.name,
      format,
      status: '失败',
      recordCount: 0,
      message: `导入失败（编号 ${entry.sequence}）：${entry.reason}`,
    }
  }

  const importedAt = new Date().toISOString()
  const gearRows = listRows('gear')
  let gearDraft = gearRows
  let createdCount = 0
  let mergedCount = 0
  for (const row of rows) {
    const result = upsertInspection(row, {
      format,
      sourceFile: file.name,
      importedAt,
      asIndependent: options.asIndependent,
    })
    if (result.created) {
      const mirrored = mirrorToGear(gearDraft, result.inspection)
      gearDraft = mirrored.rows
      createdCount += 1
    } else {
      mergedCount += 1
    }
  }
  saveRows('gear', gearDraft)

  const entry = recordHistory({
    sequence: fixedSequence,
    fileName: file.name,
    format,
    status: '成功',
    fingerprint,
    recordCount: rows.length,
    reason:
      mergedCount > 0
        ? `新建 ${createdCount} 条，迟到同车同日记录并入 ${mergedCount} 条（原值与来源均保留）`
        : `导入 ${rows.length} 条车检记录`,
  })

  // V2 包里随附的补给凭据：只登记来源，不替用户确认任何领料。
  if (pkg && pkg.receipts.length > 0) {
    attachPackagedReceipts(pkg.receipts, file.name)
  }

  return {
    ok: true,
    duplicate: false,
    sequence: entry.sequence,
    fileName: file.name,
    format,
    status: '成功',
    recordCount: rows.length,
    message: `文件「${file.name}」导入成功（编号 ${entry.sequence}）：新建 ${createdCount} 条${
      mergedCount ? `，并入迟到记录 ${mergedCount} 条` : ''
    }`,
  }
}

/** V2 交换包携带的凭据只做登记（来源标记为包文件），确认动作仍由人工核对触发。 */
function attachPackagedReceipts(receipts: V2Receipt[], sourceFile: string): void {
  const links = listReceiptLinks()
  const known = new Set(links.map((link) => `${link.receiptNo}#${link.supplyId}`))
  for (const receipt of receipts) {
    const key = `${receipt.receiptNo}#${receipt.supplyRowId}`
    if (known.has(key)) continue
    const inspection = listInspections().find(
      (item) =>
        item.vehicleNo === receipt.vehicleNo && item.inspectDate === receipt.inspectDate,
    )
    if (!inspection) continue
    links.push({
      receiptNo: receipt.receiptNo,
      supplyId: receipt.supplyRowId,
      supplyNo: '',
      inspectionRecordId: inspection.recordId,
      vehicleNo: receipt.vehicleNo,
      inspectDate: receipt.inspectDate,
      sourceFile,
      format: 'v2',
      linkedAt: new Date().toISOString(),
      independent: false,
    })
  }
  saveReceiptLinks(links)
}

export interface ReconcileResult {
  ok: boolean
  message: string
  inspection?: StoredInspection
  link?: ReceiptLink
}

/**
 * 装备消耗待办核对：用补给对照凭据查实际领料来源，落账后回写 supply 行。
 * 重复确认、归属此前车检等拦截全部在 decideReconcile 里判定，这里只负责落账。
 */
export function reconcileSupply(input: ReconcileInput): ReconcileResult {
  const decision = decideReconcile(listInspections(), listReceiptLinks(), input)
  if (decision.outcome === 'no-inspection' || decision.outcome === 'missing-receipt') {
    return { ok: false, message: decision.message }
  }
  if (decision.outcome === 'duplicate-blocked' || decision.outcome === 'belongs-to-earlier') {
    return { ok: false, message: decision.message }
  }

  const targetInspection = listInspections().find(
    (item) => item.recordId === decision.target.recordId,
  )
  if (!targetInspection) {
    return { ok: false, message: `车检记录 ${decision.target.recordId} 已不存在，无法回写` }
  }
  const inspection = targetInspection
  const supplyRows = listRows('supply')
  const index = supplyRows.findIndex((row) => Number(row.id) === input.supplyId)
  if (index < 0) {
    return { ok: false, message: `没有找到编号为 ${input.supplyId} 的装备消耗记录` }
  }
  const linkedAt = new Date().toISOString()
  const links = listReceiptLinks()
  const link: ReceiptLink = {
    receiptNo: input.receiptNo.trim(),
    supplyId: input.supplyId,
    supplyNo: String(supplyRows[index]['消耗编号'] ?? ''),
    inspectionRecordId: inspection.recordId,
    vehicleNo: inspection.vehicleNo,
    inspectDate: inspection.inspectDate,
    sourceFile: inspection.sourceFile,
    format: inspection.format,
    linkedAt,
    independent: decision.outcome === 'independent-confirm',
  }
  links.push(link)
  saveReceiptLinks(links)

  const nextRows = [...supplyRows]
  nextRows[index] = annotateSupplyRow(supplyRows[index], {
    inspection,
    receiptNo: link.receiptNo,
    independent: link.independent,
    linkedAt,
  })
  saveRows('supply', nextRows)

  return { ok: true, message: decision.message, inspection, link }
}

export interface SupplyTrace {
  supplyId: number
  supplyNo: string
  links: (ReceiptLink & { inspection?: StoredInspection })[]
}

/** 回查某条领料实际采用了哪次车检、凭据与文件来源。 */
export function traceSupply(supplyId: number): SupplyTrace {
  const links = listReceiptLinks()
    .filter((link) => link.supplyId === supplyId)
    .map((link) => ({
      ...link,
      inspection: listInspections().find((item) => item.recordId === link.inspectionRecordId),
    }))
  const supplyRow = listRows('supply').find((row) => Number(row.id) === supplyId)
  return {
    supplyId,
    supplyNo: supplyRow ? String(supplyRow['消耗编号'] ?? '') : '',
    links,
  }
}

/** 按车检记录回查：同车两次独立车检各自的凭据分别列出。 */
export function traceInspection(recordId: string): { inspection?: StoredInspection; links: ReceiptLink[] } {
  return {
    inspection: listInspections().find((item) => item.recordId === recordId),
    links: listReceiptLinks().filter((link) => link.inspectionRecordId === recordId),
  }
}

export function exportV2Package(): { filename: string; content: string } {
  const receipts: V2Receipt[] = listReceiptLinks().map((link) => ({
    receiptNo: link.receiptNo,
    vehicleNo: link.vehicleNo,
    inspectDate: link.inspectDate,
    supplyRowId: link.supplyId,
  }))
  return buildV2Package(listInspections(), receipts)
}

export {
  listImportHistory,
  listInspections,
  listReceiptLinks,
  resetInspectionData,
}
