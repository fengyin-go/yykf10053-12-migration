/**
 * 车检交换领域逻辑（纯函数，不依赖 DOM / localStorage）。
 *
 * 两种车检数据载体：
 * - legacy-csv：旧机「未分版本单表 CSV」，表头按列名映射，保留里程等字段原值（含前导 0）。
 * - v2：新版交换格式（JSON 信封），除车检记录外可携带补给对照凭据，供离线包之间交换。
 */

export type InspectionFormat = 'v2' | 'legacy-csv'

export interface ParsedInspectionRow {
  vehicleNo: string
  inspectDate: string
  /** 里程读数：按原始字符串保留，例如 "01820" 不转数字、不丢前导零 */
  mileage: string
  fuel: string
  lead: string
  note: string
}

export interface V2Receipt {
  receiptNo: string
  vehicleNo: string
  inspectDate: string
  supplyRowId: number
}

export interface V2Package {
  exchangeFormat: 'rescue-vehicle-inspection'
  formatVersion: 'V2'
  exportedAt: string
  inspections: ParsedInspectionRow[]
  receipts: V2Receipt[]
}

export interface StoredInspectionLite {
  recordId: string
  vehicleNo: string
  inspectDate: string
  mileage: string
  format: InspectionFormat
  sourceFile: string
  importedAt: string
  sequence: number
}

export interface ReceiptLinkLite {
  receiptNo: string
  supplyId: number
  inspectionRecordId: string
}

export type ReconcileOutcome =
  | { outcome: 'confirmed'; target: StoredInspectionLite; message: string }
  | {
      outcome: 'independent-confirm'
      target: StoredInspectionLite
      prior: ReceiptLinkLite[]
      message: string
    }
  | {
      outcome: 'duplicate-blocked'
      prior: ReceiptLinkLite[]
      message: string
    }
  | {
      outcome: 'belongs-to-earlier'
      target: StoredInspectionLite
      prior: ReceiptLinkLite[]
      message: string
    }
  | { outcome: 'no-inspection'; message: string }
  | { outcome: 'missing-receipt'; message: string }

export interface ReconcileInput {
  vehicleNo: string
  inspectDate: string
  receiptNo: string
  supplyId: number
  inspectionId?: string
  /** 显式声明这是同车的另一次独立车检，允许另办领料 */
  independent?: boolean
}

/** 32 位 FNV-1a，输出 8 位十六进制，浏览器与 Node 结果一致。 */
export function fnv1a(input: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

/** 文件指纹：去掉 BOM、统一换行后哈希，同一文件重复导入可识别。 */
export function fileFingerprint(text: string): string {
  const normalized = text.replace(/^﻿/, '').replace(/\r\n/g, '\n').trimEnd()
  return fnv1a(normalized)
}

/** 同一次车检的业务身份：车辆编号 + 检查日期。 */
export function inspectionIdentity(vehicleNo: string, inspectDate: string): string {
  return `${vehicleNo.trim()}|${inspectDate.trim()}`
}

export function baseRecordId(vehicleNo: string, inspectDate: string): string {
  return `INS-${fnv1a(inspectionIdentity(vehicleNo, inspectDate)).slice(0, 10)}`
}

/**
 * 通用 CSV 解析：支持引号转义、CRLF、BOM；跳过完全空白行。
 * 不做数字强转，所有单元格保持字符串原值。
 */
export function parseCsv(text: string): string[][] {
  let source = text
  if (source.charCodeAt(0) === 0xfeff) source = source.slice(1)
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]
    if (inQuotes) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          field += '"'
          i += 1
        } else {
          inQuotes = false
        }
      } else {
        field += ch
      }
    } else if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      row.push(field)
      field = ''
    } else if (ch === '\n') {
      row.push(field)
      rows.push(row)
      row = []
      field = ''
    } else if (ch !== '\r') {
      field += ch
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field)
    rows.push(row)
  }
  return rows.filter((cells) => cells.some((cell) => cell.trim() !== ''))
}

function csvCell(value: unknown): string {
  const text = value === null || value === undefined ? '' : String(value)
  return `"${text.replace(/"/g, '""')}"`
}

export function serializeCsv(rows: (string | number)[][]): string {
  return `﻿${rows.map((row) => row.map(csvCell).join(',')).join('\n')}`
}

/** 依据文件名与内容开头判断交换格式，具体合法性交由对应解析器校验。 */
export function detectFormat(fileName: string, text: string): InspectionFormat {
  const head = text.trimStart().replace(/^﻿/, '')
  if (fileName.toLowerCase().endsWith('.json') || head.startsWith('{')) {
    return 'v2'
  }
  return 'legacy-csv'
}

/**
 * 解析旧版单表 CSV。表头按列名匹配，兼容导出文件里的 id、status 等额外列。
 * 任何结构性错误都抛异常，由上层整单记为失败，保证不会写入半条数据。
 */
export function parseLegacyCsv(text: string, fileName: string): ParsedInspectionRow[] {
  const table = parseCsv(text)
  if (table.length === 0) {
    throw new Error(`文件「${fileName}」内容为空，无法导入`)
  }
  const header = table[0].map((cell) => cell.trim())
  const indexOf = (name: string): number => header.findIndex((cell) => cell === name)
  const required = ['车辆编号', '检查日期', '里程读数']
  const missing = required.filter((name) => indexOf(name) < 0)
  if (missing.length > 0) {
    throw new Error(`文件「${fileName}」缺少旧版车检 CSV 必需列：${missing.join('、')}`)
  }
  const iVehicle = indexOf('车辆编号')
  const iDate = indexOf('检查日期')
  const iMileage = indexOf('里程读数')
  const iFuel = indexOf('燃油余量')
  const iLead = indexOf('负责人')
  const iNote = indexOf('附注')

  const rows: ParsedInspectionRow[] = []
  table.slice(1).forEach((cells, offset) => {
    const vehicleNo = (cells[iVehicle] ?? '').trim()
    const inspectDate = (cells[iDate] ?? '').trim()
    if (!vehicleNo || !inspectDate) {
      throw new Error(
        `文件「${fileName}」第 ${offset + 2} 行缺少车辆编号或检查日期，整单导入失败，可按原编号重试`,
      )
    }
    rows.push({
      vehicleNo,
      inspectDate,
      // 里程原值保留：不 trim、不转数字，"01820" 仍是 "01820"
      mileage: cells[iMileage] ?? '',
      fuel: iFuel >= 0 ? (cells[iFuel] ?? '').trim() : '',
      lead: iLead >= 0 ? (cells[iLead] ?? '').trim() : '',
      note: iNote >= 0 ? (cells[iNote] ?? '').trim() : '',
    })
  })
  if (rows.length === 0) {
    throw new Error(`文件「${fileName}」没有可导入的车检记录`)
  }
  return rows
}

/** 解析新版 V2 交换信封，校验格式标识与必填字段。 */
export function parseV2Package(text: string, fileName: string): V2Package {
  let pkg: V2Package
  try {
    pkg = JSON.parse(text) as V2Package
  } catch {
    throw new Error(`文件「${fileName}」不是有效的新版交换格式（JSON 解析失败）`)
  }
  if (
    !pkg ||
    pkg.exchangeFormat !== 'rescue-vehicle-inspection' ||
    pkg.formatVersion !== 'V2'
  ) {
    throw new Error(`文件「${fileName}」缺少车检交换 V2 格式标识，导入失败`)
  }
  if (!Array.isArray(pkg.inspections)) {
    throw new Error(`文件「${fileName}」的 inspections 不是数组，导入失败`)
  }
  pkg.inspections.forEach((row, offset) => {
    if (!row.vehicleNo?.trim() || !row.inspectDate?.trim()) {
      throw new Error(`文件「${fileName}」第 ${offset + 1} 条车检缺少车辆编号或检查日期`)
    }
  })
  return {
    exchangeFormat: 'rescue-vehicle-inspection',
    formatVersion: 'V2',
    exportedAt: pkg.exportedAt ?? '',
    inspections: pkg.inspections.map((row) => ({
      vehicleNo: row.vehicleNo.trim(),
      inspectDate: row.inspectDate.trim(),
      mileage: row.mileage ?? '',
      fuel: row.fuel ?? '',
      lead: row.lead ?? '',
      note: row.note ?? '',
    })),
    receipts: Array.isArray(pkg.receipts) ? pkg.receipts : [],
  }
}

/** 组装新版交换信封，把已落地的补给对照凭据随车检记录一起带出。 */
export function buildV2Package(
  inspections: StoredInspectionLite[],
  receipts: V2Receipt[],
): { filename: string; content: string } {
  const pkg: V2Package = {
    exchangeFormat: 'rescue-vehicle-inspection',
    formatVersion: 'V2',
    exportedAt: new Date().toISOString(),
    inspections: inspections.map((item) => ({
      vehicleNo: item.vehicleNo,
      inspectDate: item.inspectDate,
      mileage: item.mileage,
      fuel: '',
      lead: '',
      note: '',
    })),
    receipts,
  }
  return { filename: `vehicle-inspections-v2-${Date.now()}.json`, content: JSON.stringify(pkg, null, 2) }
}

function latestOf(records: StoredInspectionLite[]): StoredInspectionLite {
  return [...records].sort((a, b) => {
    const byTime = b.importedAt.localeCompare(a.importedAt)
    return byTime !== 0 ? byTime : b.recordId.localeCompare(a.recordId)
  })[0]
}

/**
 * 补给核对判定（纯函数）：
 * - 找不到车检 / 凭据缺失：直接失败，不产生任何确认。
 * - 同一领料行已关联到目标车检：迟到的重复表不能重复确认同一次实际领料。
 * - 已关联过别的车检且未声明独立：提示它属于此前那次检查，需显式确认独立后才另办。
 * - 声明独立的第二次车检：允许各自持有凭据并分别回查。
 */
export function decideReconcile(
  inspections: StoredInspectionLite[],
  links: ReceiptLinkLite[],
  input: ReconcileInput,
): ReconcileOutcome {
  const receiptNo = input.receiptNo.trim()
  if (!receiptNo) {
    return { outcome: 'missing-receipt', message: '请填写补给对照凭据编号' }
  }
  const identity = inspectionIdentity(input.vehicleNo, input.inspectDate)
  const candidates = inspections.filter(
    (item) => inspectionIdentity(item.vehicleNo, item.inspectDate) === identity,
  )
  if (candidates.length === 0) {
    return {
      outcome: 'no-inspection',
      message: `没有找到车辆 ${input.vehicleNo} 在 ${input.inspectDate} 的车检记录，无法核对领料来源`,
    }
  }
  const target =
    (input.inspectionId
      ? candidates.find((item) => item.recordId === input.inspectionId)
      : undefined) ?? latestOf(candidates)

  const prior = links.filter((link) => link.supplyId === input.supplyId)
  if (prior.length > 0) {
    if (prior.some((link) => link.inspectionRecordId === target.recordId)) {
      return {
        outcome: 'duplicate-blocked',
        prior,
        message: `该领料已凭凭据 ${prior
          .map((link) => link.receiptNo)
          .join('、')} 关联到本次车检（${target.vehicleNo}/${target.inspectDate}），迟到表不能重复确认同一次实际领料`,
      }
    }
    if (input.independent) {
      return {
        outcome: 'independent-confirm',
        target,
        prior,
        message: `已按同车第 ${target.sequence} 次独立车检另办领料，凭据 ${receiptNo} 单独回查`,
      }
    }
    return {
      outcome: 'belongs-to-earlier',
      target,
      prior,
      message: `该领料此前已关联车检 ${prior
        .map((link) => link.inspectionRecordId)
        .join('、')}（凭据 ${prior
        .map((link) => link.receiptNo)
        .join('、')}）。若这是另一次独立车检，请勾选「独立车检」后再办领料`,
    }
  }
  return {
    outcome: 'confirmed',
    target,
    message: `领料已凭凭据 ${receiptNo} 关联到车检 ${target.recordId}（来源：${target.sourceFile}）`,
  }
}
