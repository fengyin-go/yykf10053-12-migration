/**
 * 车检交换 / 补给核对验收测试（node:test，配合 esbuild 打包后在 Node 下运行）。
 * 覆盖题面剧情：V8 新表先核对、同日旧表迟到不重复确认、同车二检独立另办、
 * 里程 01820 原值保留、失败按原编号重试、文件选择器取消不落账、V2 往返。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  decideReconcile,
  fileFingerprint,
  parseLegacyCsv,
  parseV2Package,
} from '../src/domain/inspection-io'
import { resetRows, listRows, saveRows } from '../src/data/local-store'
import {
  checkLegacyGearList,
  exportV2Package,
  importInspectionFile,
  listImportHistory,
  listInspections,
  listReceiptLinks,
  reconcileSupply,
  resetInspectionData,
  retryInspectionFile,
  traceInspection,
  traceSupply,
} from '../src/api/inspection-service'
import { resetInspectionData as resetStore } from '../src/data/inspection-store'

const V2_FILE = 'v8-v2-inspection.json'
const OLD_CSV = 'v8-legacy-shift-share.csv'
const SECOND_CSV = 'v8-second-check.csv'
const VEHICLE = 'V8'
const DAY = '2026-12-03'

const v2Package = JSON.stringify({
  exchangeFormat: 'rescue-vehicle-inspection',
  formatVersion: 'V2',
  exportedAt: '2026-12-03T08:00:00.000Z',
  inspections: [
    { vehicleNo: 'V8', inspectDate: DAY, mileage: '01820', fuel: '3/4', lead: '张三', note: '班中手机记录' },
  ],
  receipts: [],
})

// 旧机未分版本单表 CSV：带 BOM、引号包裹，里程 01820 必须原样保留
const legacyCsv =
  '﻿"车辆编号","检查日期","燃油余量","里程读数","负责人","附注"\n' +
  `"V8","${DAY}","1/2","01820","李四","随班分享的旧车检表"\n`

const secondCheckCsv =
  '﻿"车辆编号","检查日期","燃油余量","里程读数","负责人","附注"\n' +
  `"V8","${DAY}","1/4","01856","王五","回站后实际第二次车检"\n`

const badCsv = '"编号","日期"\n"X","2026-12-03"\n'

function resetAll() {
  resetInspectionData()
  resetRows('gear')
  resetRows('supply')
}

test('旧版 CSV 解析保留里程 01820 原值（不丢前导零、不转数字）', () => {
  const rows = parseLegacyCsv(legacyCsv, OLD_CSV)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].vehicleNo, 'V8')
  assert.equal(rows[0].inspectDate, DAY)
  assert.equal(rows[0].mileage, '01820')
  assert.equal(typeof rows[0].mileage, 'string')
})

test('V2 交换信封可解析并通过格式标识校验', () => {
  const pkg = parseV2Package(v2Package, V2_FILE)
  assert.equal(pkg.formatVersion, 'V2')
  assert.equal(pkg.inspections[0].mileage, '01820')
  assert.throws(() => parseV2Package('{not-json', V2_FILE), /JSON/)
  assert.throws(
    () => parseV2Package(JSON.stringify({ formatVersion: 'V1' }), V2_FILE),
    /格式标识/,
  )
})

test('完整剧情：新表核对 -> 旧表迟到不重复确认 -> 二检独立另办 -> 回查区分来源', () => {
  resetAll()

  // 0. 旧机环境留存的车辆清单：先在 gear 里造一条同车同日、里程被回站更正的记录
  const seededGear = listRows('gear')
  const correctedGearId = Math.max(0, ...seededGear.map((r) => Number(r.id))) + 1
  const gearWithLegacy = [
    ...seededGear,
    {
      id: correctedGearId,
      status: '待确认',
      pending: true,
      abnormal: false,
      车辆编号: 'V8',
      检查日期: DAY,
      燃油余量: '1/2',
      里程读数: '01831', // 回站更正后的里程，与旧表 01820 不同
      负责人: '李四',
      附注: '旧机留存清单',
    },
  ]
  saveRows('gear', gearWithLegacy)

  // 1. 新格式上线前校验旧机清单（只读，能对上同车同日，并同时看到文件原值 01820）
  const precheck = checkLegacyGearList({ name: OLD_CSV, text: legacyCsv })
  assert.equal(precheck.matches.length, 1)
  assert.equal(precheck.matches[0].legacyCount, 1)
  assert.equal(precheck.legacyRows[0].mileage, '01820')

  // 2. 先用新表（V2）核对 V8 的领料
  const firstImport = importInspectionFile({ name: V2_FILE, text: v2Package }, { asIndependent: false })
  assert.equal(firstImport.ok, true)
  assert.equal(firstImport.status, '成功')
  const inspectionsAfterFirst = listInspections()
  assert.equal(inspectionsAfterFirst.length, 1)
  const firstRecord = inspectionsAfterFirst[0]
  assert.equal(firstRecord.vehicleNo, 'V8')
  assert.equal(firstRecord.inspectDate, DAY)
  assert.equal(firstRecord.mileage, '01820')
  assert.equal(firstRecord.format, 'v2')
  assert.equal(firstRecord.sequence, 1)

  // V2 导入已镜像进旧版 gear 表，旧版构建读得到车辆编号、日期、里程原值
  const mirrored = listRows('gear').find((r) => r['车检记录编号'] === firstRecord.recordId)
  assert.ok(mirrored, 'gear 镜像必须存在')
  assert.equal(mirrored!['车辆编号'], 'V8')
  assert.equal(mirrored!['检查日期'], DAY)
  assert.equal(mirrored!['里程读数'], '01820')
  assert.equal(mirrored!['交换格式'], 'v2')

  // 3. 用补给对照凭据核对第一条装备消耗待办
  const supplyId = Number(listRows('supply')[0].id)
  const firstReconcile = reconcileSupply({
    supplyId,
    vehicleNo: VEHICLE,
    inspectDate: DAY,
    receiptNo: 'REC-2026-1203-01',
  })
  assert.equal(firstReconcile.ok, true)
  const supplyRow = listRows('supply').find((r) => Number(r.id) === supplyId)!
  assert.equal(supplyRow['补给凭据编号'], 'REC-2026-1203-01')
  assert.equal(supplyRow['车检记录编号'], firstRecord.recordId)
  assert.equal(supplyRow['车检格式'], 'v2')
  assert.equal(supplyRow['pending'], false)

  // 4. 旧 CSV 迟到：同车同日，并入既有记录而不是新建第二次车检
  const lateImport = importInspectionFile({ name: OLD_CSV, text: legacyCsv }, { asIndependent: false })
  assert.equal(lateImport.ok, true)
  const inspectionsAfterLate = listInspections()
  assert.equal(inspectionsAfterLate.length, 1, '迟到旧表不能产生新的车检记录')
  const merged = inspectionsAfterLate[0]
  assert.equal(merged.mergedFrom.length, 1)
  assert.equal(merged.mergedFrom[0].sourceFile, OLD_CSV)
  assert.equal(merged.mergedFrom[0].format, 'legacy-csv')
  assert.equal(merged.mergedFrom[0].mileage, '01820')

  // 5. 再交同车同日旧表触发核对：必须判定属于此前那次检查，不能重复确认
  const duplicate = reconcileSupply({
    supplyId,
    vehicleNo: VEHICLE,
    inspectDate: DAY,
    receiptNo: 'REC-2026-1203-99',
  })
  assert.equal(duplicate.ok, false)
  assert.match(duplicate.message, /不能重复确认同一次实际领料|此前已关联/)
  // supply 行仍是第一次的凭据，没被覆盖
  const unchanged = listRows('supply').find((r) => Number(r.id) === supplyId)!
  assert.equal(unchanged['补给凭据编号'], 'REC-2026-1203-01')
  assert.equal(listReceiptLinks().filter((l) => l.supplyId === supplyId).length, 1)

  // 6. 同车实际第二次独立车检：声明独立后另办领料
  const secondImport = importInspectionFile(
    { name: SECOND_CSV, text: secondCheckCsv },
    { asIndependent: true },
  )
  assert.equal(secondImport.ok, true)
  const twoChecks = listInspections()
  assert.equal(twoChecks.length, 2)
  const secondRecord = twoChecks.find((r) => r.sequence === 2)!
  assert.ok(secondRecord.recordId.endsWith('-2'))
  assert.equal(secondRecord.mileage, '01856')
  assert.equal(secondRecord.format, 'legacy-csv')

  // 未声明独立时系统先拦下，提示它可能属于此前那次检查
  const notYetIndependent = reconcileSupply({
    supplyId,
    vehicleNo: VEHICLE,
    inspectDate: DAY,
    receiptNo: 'REC-2026-1203-02',
    inspectionId: secondRecord.recordId,
  })
  assert.equal(notYetIndependent.ok, false)
  assert.match(notYetIndependent.message, /独立车检/)

  // 显式声明独立后，第二次车检可另办领料
  const independent = reconcileSupply({
    supplyId,
    vehicleNo: VEHICLE,
    inspectDate: DAY,
    receiptNo: 'REC-2026-1203-02',
    inspectionId: secondRecord.recordId,
    independent: true,
  })
  assert.equal(independent.ok, true)

  // 7. 回查：显示采用的车检及对应文件来源，两条凭据分别可查
  const trace = traceSupply(supplyId)
  assert.equal(trace.links.length, 2)
  const sources = trace.links.map((l) => ({ receipt: l.receiptNo, record: l.inspectionRecordId, file: l.sourceFile, format: l.format }))
  assert.deepEqual(
    sources,
    [
      { receipt: 'REC-2026-1203-01', record: firstRecord.recordId, file: V2_FILE, format: 'v2' },
      { receipt: 'REC-2026-1203-02', record: secondRecord.recordId, file: SECOND_CSV, format: 'legacy-csv' },
    ],
  )
  const firstTrace = traceInspection(firstRecord.recordId)
  assert.equal(firstTrace.links.length, 1)
  const secondTrace = traceInspection(secondRecord.recordId)
  assert.equal(secondTrace.links.length, 1)
  assert.equal(secondTrace.links[0].independent, true)

  // 8. 同一条迟到旧表再导一次：指纹去重跳过，不重复确认
  const again = importInspectionFile({ name: OLD_CSV, text: legacyCsv }, { asIndependent: false })
  assert.equal(again.status, '跳过')
  assert.equal(again.duplicate, true)
  assert.equal(listInspections().length, 2)
})

test('文件选择器取消语义：未确认导入前没有任何落账，取消不产生确认', () => {
  resetAll()
  // 视图层在未拿到文件（选择器取消）时根本不会调用 importInspectionFile；
  // 服务层这一侧的保证是：只调用预检不写 inspection / gear / supply / history
  const beforeInspections = listInspections().length
  const beforeGear = listRows('gear').length
  const beforeHistory = listImportHistory().length
  checkLegacyGearList({ name: OLD_CSV, text: legacyCsv })
  assert.equal(listInspections().length, beforeInspections)
  assert.equal(listRows('gear').length, beforeGear)
  assert.equal(listImportHistory().length, beforeHistory)
  assert.equal(listReceiptLinks().length, 0)
})

test('导入失败整单留痕并保留编号，修正后可按原编号重试成功', () => {
  resetAll()
  const failed = importInspectionFile({ name: 'broken.csv', text: badCsv }, { asIndependent: false })
  assert.equal(failed.ok, false)
  assert.equal(failed.status, '失败')
  const failedEntry = listImportHistory().find((h) => h.sequence === failed.sequence)!
  assert.match(failedEntry.reason, /必需列/)
  assert.equal(listInspections().length, 0)
  assert.equal(listRows('gear').filter((r) => r['车检记录编号']).length, 0)

  // 用修正后的同编号文件重试成功（重试入口在视图上对应「按原编号重试」）
  const retried = retryInspectionFile(failed.sequence, { name: 'broken.csv', text: legacyCsv }, { asIndependent: false })
  assert.equal(retried.ok, true)
  assert.equal(retried.sequence, failed.sequence, '重试必须沿用失败记录的原编号')
  assert.equal(listInspections().length, 1)
  // 失败记录仍在历史中可追溯，成功记录排在其后
  const history = listImportHistory()
  assert.ok(history.some((h) => h.status === '失败'))
  assert.ok(history.some((h) => h.status === '成功' && h.sequence === failed.sequence))
})

test('V2 导出往返：导出的交换包可再导入，凭据随车检记录携带', () => {
  resetAll()
  importInspectionFile({ name: V2_FILE, text: v2Package }, { asIndependent: false })
  const supplyId = Number(listRows('supply')[0].id)
  reconcileSupply({ supplyId, vehicleNo: VEHICLE, inspectDate: DAY, receiptNo: 'REC-EXPORT-1' })

  const exported = exportV2Package()
  const pkg = parseV2Package(exported.content, exported.filename)
  assert.equal(pkg.inspections[0].mileage, '01820')
  assert.equal(pkg.receipts[0].receiptNo, 'REC-EXPORT-1')

  // 全量重置后导入导出包，数据能还原
  resetStore()
  resetRows('gear')
  const roundTrip = importInspectionFile(
    { name: exported.filename, text: exported.content },
    { asIndependent: false },
  )
  assert.equal(roundTrip.ok, true)
  assert.equal(listInspections()[0].mileage, '01820')
})

test('纯判定：找不到车检、凭据缺失都不产生确认', () => {
  const noReceipt = decideReconcile([], [], {
    supplyId: 1,
    vehicleNo: 'V9',
    inspectDate: DAY,
    receiptNo: '  ',
  })
  assert.equal(noReceipt.outcome, 'missing-receipt')
  const noInspection = decideReconcile([], [], {
    supplyId: 1,
    vehicleNo: 'V9',
    inspectDate: DAY,
    receiptNo: 'R1',
  })
  assert.equal(noInspection.outcome, 'no-inspection')
})

test('文件指纹稳定：BOM 与 CRLF 差异不影响同一文件识别', () => {
  const a = fileFingerprint(legacyCsv)
  const b = fileFingerprint(legacyCsv.replace(/\n/g, '\r\n'))
  assert.equal(a, b)
})

test('旧版 CSV 兼容列序变化与额外列（id/status 导出风格、缺可选列）', () => {
  // 列顺序打乱、带 id/status 额外列、缺燃油/负责人/附注
  const reordered =
    '"里程读数","检查日期","车辆编号","id","status"\n' +
    '"01820","2026-12-03","V8","7","待确认"\n'
  const rows = parseLegacyCsv(reordered, 'reordered.csv')
  assert.equal(rows.length, 1)
  assert.deepEqual(
    { vehicle: rows[0].vehicleNo, date: rows[0].inspectDate, mileage: rows[0].mileage },
    { vehicle: 'V8', date: '2026-12-03', mileage: '01820' },
  )
  assert.equal(rows[0].fuel, '')
  assert.throws(
    () => parseLegacyCsv('"车辆编号","检查日期"\n"V8","2026-12-03"', 'no-mileage.csv'),
    /里程读数/,
  )
})
