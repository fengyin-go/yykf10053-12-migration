<template>
  <section class="page" data-module="inspection-exchange">
    <header class="page-head">
      <div>
        <h2>车检交换</h2>
        <p class="page-desc">
          旧机未分版本单表 CSV 与可携带补给对照凭据的新版 V2 交换格式统一在此导入核对；
          车检记录镜像进车辆检查表，核对结果回写装备消耗待办，切回旧版仍可关联原回执。
        </p>
      </div>
      <div class="page-actions">
        <button class="btn primary" type="button" data-testid="open-reconcile" @click="reconcileOpen = true">
          装备消耗核对
        </button>
        <button class="btn" type="button" data-testid="export-v2" @click="downloadV2">导出 V2 交换包</button>
      </div>
    </header>

    <div class="stat-row">
      <article class="stat-card">
        <span class="stat-label">已导入车检记录</span>
        <strong class="stat-value">{{ inspections.length }}</strong>
      </article>
      <article class="stat-card">
        <span class="stat-label">补给凭据关联</span>
        <strong class="stat-value">{{ links.length }}</strong>
      </article>
      <article class="stat-card">
        <span class="stat-label">导入失败待重试</span>
        <strong class="stat-value">{{ history.filter((h) => h.status === '失败').length }}</strong>
      </article>
      <article class="stat-card">
        <span class="stat-label">迟到并入记录</span>
        <strong class="stat-value">{{ inspections.reduce((n, i) => n + i.mergedFrom.length, 0) }}</strong>
      </article>
    </div>

    <div class="import-card">
      <h3>导入车检文件</h3>
      <p class="page-desc">
        支持旧版单表 CSV（必需列：车辆编号、检查日期、里程读数）与新版 V2 JSON 交换包。
        选择文件后只做预览与旧机清单校验，确认导入前不会改动任何数据；在文件选择器里改选后取消，未选中的表不会变成已确认领料。
      </p>
      <div class="page-actions import-controls">
        <input
          ref="fileInput"
          class="file-input"
          type="file"
          accept=".csv,.json"
          data-testid="inspection-file"
          @change="onFileChosen"
        />
        <label class="check-inline">
          <input v-model="asIndependent" type="checkbox" data-testid="import-independent" />
          同车同日按另一次独立车检导入（各办各的领料）
        </label>
        <button class="btn primary" type="button" :disabled="!pendingFile" data-testid="confirm-import" @click="confirmImport">
          确认导入
        </button>
        <button class="btn ghost" type="button" :disabled="!pendingFile" data-testid="discard-pick" @click="discardPending">
          放弃所选
        </button>
      </div>
      <p v-if="notice" class="reconcile-msg" :class="noticeOk ? 'ok-text' : 'error-text'" data-testid="import-notice">
        {{ notice }}
      </p>
      <p v-if="pendingFile" class="pending-tip" data-testid="pending-file">
        已选择待导入文件：{{ pendingFile.name }}（{{ pendingFormat }}）<template v-if="retrySequence !== null">——失败重试，沿用编号 {{ retrySequence }}</template>——尚未写入，点「确认导入」才会落账
      </p>
    </div>

    <div v-if="legacyCheck" class="legacy-card" data-testid="legacy-check">
      <h3>新格式上线前校验：旧机环境留存车辆清单</h3>
      <p class="page-desc">
        只读对照车辆检查表（gear）原值：同车同日命中 {{ legacyCheck.matches.length }} 条；
        里程以文件原值为准，回站更正的差异会原样保留在导入记录里。
      </p>
      <div class="table-scroll">
        <table class="data-table">
          <thead>
            <tr><th>车辆编号</th><th>检查日期</th><th>文件里程原值</th><th>旧机清单命中数</th></tr>
          </thead>
          <tbody>
            <tr v-for="(row, idx) in legacyCheck.legacyRows" :key="idx">
              <td>{{ row.vehicleNo }}</td>
              <td>{{ row.inspectDate }}</td>
              <td data-testid="legacy-mileage">{{ row.mileage }}</td>
              <td>{{ legacyCheck.matches.find((m) => m.vehicleNo === row.vehicleNo && m.inspectDate === row.inspectDate)?.legacyCount ?? 0 }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <h3>导入历史（失败可按原编号重试）</h3>
    <div class="table-scroll">
      <table class="data-table" data-testid="history-table">
        <thead>
          <tr><th>编号</th><th>文件名</th><th>格式</th><th>状态</th><th>记录数</th><th>说明</th><th>时间</th><th>操作</th></tr>
        </thead>
        <tbody>
          <tr v-for="item in history" :key="item.sequence" :data-testid="`history-row-${item.sequence}`" :data-status="item.status">
            <td>{{ item.sequence }}</td>
            <td>{{ item.fileName }}</td>
            <td><span class="badge">{{ item.format }}</span></td>
            <td>{{ item.status }}</td>
            <td>{{ item.recordCount }}</td>
            <td>{{ item.reason }}</td>
            <td>{{ formatTime(item.importedAt) }}</td>
            <td class="row-actions">
              <button v-if="item.status === '失败'" class="link" type="button" :data-testid="`retry-${item.sequence}`" @click="retry(item)">
                按原编号重试
              </button>
              <span v-else class="page-desc">—</span>
            </td>
          </tr>
          <tr v-if="!history.length">
            <td colspan="8" class="empty-state">暂无导入记录</td>
          </tr>
        </tbody>
      </table>
    </div>

    <h3>车检记录（两种格式区分展示，原值保留）</h3>
    <div class="table-scroll">
      <table class="data-table" data-testid="inspection-table">
        <thead>
          <tr>
            <th>车检记录编号</th><th>车辆编号</th><th>检查日期</th><th>里程读数（原值）</th>
            <th>格式</th><th>来源文件</th><th>第几次车检</th><th>迟到并入</th><th>操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="item in inspections" :key="item.recordId" :data-testid="`inspection-row-${item.recordId}`">
            <td>{{ item.recordId }}</td>
            <td data-testid="inspection-vehicle">{{ item.vehicleNo }}</td>
            <td>{{ item.inspectDate }}</td>
            <td data-testid="inspection-mileage">{{ item.mileage }}</td>
            <td><span class="badge" :data-testid="`format-${item.format}`">{{ item.format }}</span></td>
            <td>{{ item.sourceFile }}</td>
            <td>第 {{ item.sequence }} 次</td>
            <td>
              <ul v-if="item.mergedFrom.length" class="merge-list">
                <li v-for="(m, idx) in item.mergedFrom" :key="idx">
                  {{ m.sourceFile }}（{{ m.format }}，里程原值「{{ m.mileage }}」）
                </li>
              </ul>
              <span v-else>—</span>
            </td>
            <td class="row-actions">
              <button class="link" type="button" :data-testid="`trace-${item.recordId}`" @click="showTrace(item.recordId)">
                回查凭据
              </button>
            </td>
          </tr>
          <tr v-if="!inspections.length">
            <td colspan="9" class="empty-state">暂无车检记录，请先导入 CSV 或 V2 交换包</td>
          </tr>
        </tbody>
      </table>
    </div>

    <div class="trace-panel" data-testid="trace-panel">
      <h3>领料来源回查</h3>
      <div class="page-actions">
        <input v-model="traceSupplyId" placeholder="输入装备消耗记录 id（数字）" data-testid="trace-supply-input" />
        <button class="btn" type="button" data-testid="trace-supply-btn" @click="runSupplyTrace">回查领料</button>
      </div>
      <div v-if="traceResult">
        <p v-if="!traceResult.links.length" class="page-desc">领料 {{ traceResult.supplyNo || traceResult.supplyId }} 尚未关联任何车检凭据。</p>
        <ul v-else class="trace-list">
          <li v-for="(link, idx) in traceResult.links" :key="idx" :data-testid="`trace-link-${idx}`">
            凭据 <strong>{{ link.receiptNo }}</strong> → 采用车检
            <strong>{{ link.inspectionRecordId }}</strong>（{{ link.vehicleNo }}/{{ link.inspectDate }}
            ，第 {{ link.inspection?.sequence ?? '?' }} 次，{{ link.format }}，文件来源 {{ link.sourceFile }}
            ）<template v-if="link.independent">｜独立车检另办</template>
          </li>
        </ul>
      </div>
      <div v-if="inspectionTrace">
        <p class="page-desc">
          车检 {{ inspectionTrace.inspection?.recordId }}（{{ inspectionTrace.inspection?.sourceFile }}）
          已关联凭据：{{ inspectionTrace.links.map((l) => l.receiptNo).join('、') || '无' }}
        </p>
      </div>
    </div>

    <SupplyReconcileDialog :open="reconcileOpen" @close="reconcileOpen = false" @done="refresh" />
  </section>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue'

import {
  checkLegacyGearList,
  exportV2Package,
  importInspectionFile,
  listImportHistory,
  retryInspectionFile,
  traceInspection,
  traceSupply,
  type ImportedFile,
  type ImportResult,
  type LegacyGearCheck,
} from '@/api/inspection-service'
import {
  listInspections,
  listReceiptLinks,
  type ImportHistoryEntry,
  type ReceiptLink,
  type StoredInspection,
} from '@/data/inspection-store'
import SupplyReconcileDialog from '@/components/SupplyReconcileDialog.vue'

interface PendingPick extends ImportedFile {
  result?: ImportResult
}

const fileInput = ref<HTMLInputElement | null>(null)
const pendingFile = ref<PendingPick | null>(null)
const pendingFormat = ref('')
const retrySequence = ref<number | null>(null)
const asIndependent = ref(false)
const notice = ref('')
const noticeOk = ref(false)
const legacyCheck = ref<LegacyGearCheck | null>(null)
const inspections = ref<StoredInspection[]>([])
const links = ref<ReceiptLink[]>([])
const history = ref<ImportHistoryEntry[]>([])
const reconcileOpen = ref(false)
const traceSupplyId = ref('')
const traceResult = ref<ReturnType<typeof traceSupply> | null>(null)
const inspectionTrace = ref<ReturnType<typeof traceInspection> | null>(null)

const refresh = () => {
  inspections.value = listInspections()
  links.value = listReceiptLinks()
  history.value = listImportHistory().sort((a, b) => b.sequence - a.sequence)
}

onMounted(refresh)

function readFile(input: HTMLInputElement): Promise<ImportedFile | null> {
  const file = input.files?.[0]
  if (!file) return Promise.resolve(null)
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve({ name: file.name, text: String(reader.result ?? '') })
    reader.onerror = () => reject(new Error(`文件「${file.name}」读取失败`))
    reader.readAsText(file, 'utf-8')
  })
}

/**
 * 文件选择器交互：
 * - 改选另一个文件再点取消，change 不会触发，pendingFile 保持原值或为空，未选中的表不会落账。
 * - 选中文件只做解析预览与旧机清单校验，任何写入都要等「确认导入」。
 */
async function onFileChosen(event: Event) {
  const input = event.target as HTMLInputElement
  notice.value = ''
  const chosen = await readFile(input)
  // 清空 value，保证同一文件再次选择仍会触发 change；取消时 value 为空也不会清空已有选择
  input.value = ''
  if (!chosen) {
    return
  }
  pendingFile.value = chosen
  retrySequence.value = null
  pendingFormat.value = chosen.name.toLowerCase().endsWith('.json') ? 'v2' : 'legacy-csv'
  try {
    // 旧版 CSV 在新格式上线前先校验旧机环境留存的车辆清单
    if (pendingFormat.value === 'legacy-csv') {
      legacyCheck.value = checkLegacyGearList(chosen)
    } else {
      legacyCheck.value = null
    }
    notice.value = `文件「${chosen.name}」已读取并通过预检，等待确认导入`
    noticeOk.value = true
  } catch (error) {
    legacyCheck.value = null
    notice.value = error instanceof Error ? error.message : '文件预检失败'
    noticeOk.value = false
  }
}

function discardPending() {
  pendingFile.value = null
  retrySequence.value = null
  legacyCheck.value = null
  notice.value = '已放弃所选文件，未产生任何数据变更'
  noticeOk.value = true
}

function confirmImport() {
  if (!pendingFile.value) return
  const target = pendingFile.value
  const result =
    retrySequence.value === null
      ? importInspectionFile({ name: target.name, text: target.text }, { asIndependent: asIndependent.value })
      : retryInspectionFile(
          retrySequence.value,
          { name: target.name, text: target.text },
          { asIndependent: asIndependent.value },
        )
  notice.value = result.message
  noticeOk.value = result.ok
  if (result.ok) {
    pendingFile.value = null
    retrySequence.value = null
    legacyCheck.value = null
  }
  refresh()
}

/** 失败重试：重新选择修正后的文件；编号沿用失败记录，历史里能对上原编号。 */
function retry(entry: ImportHistoryEntry) {
  retrySequence.value = entry.sequence
  notice.value = `请重新选择用于替换编号 ${entry.sequence} 失败文件「${entry.fileName}」的表（确认导入时沿用原编号，失败原因保留可追溯）`
  noticeOk.value = true
  fileInput.value?.click()
}

function showTrace(recordId: string) {
  inspectionTrace.value = traceInspection(recordId)
}

function runSupplyTrace() {
  const id = Number(traceSupplyId.value)
  if (!Number.isFinite(id) || id <= 0) {
    notice.value = '请输入有效的装备消耗记录 id'
    noticeOk.value = false
    return
  }
  traceResult.value = traceSupply(id)
}

function downloadV2() {
  const { filename, content } = exportV2Package()
  const blob = new Blob([content], { type: 'application/json;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  document.body.removeChild(anchor)
  URL.revokeObjectURL(url)
}

function formatTime(iso: string): string {
  return iso ? iso.replace('T', ' ').slice(0, 19) : ''
}
</script>

<style scoped>
.import-card,
.legacy-card,
.trace-panel {
  background: #fff;
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 16px;
  margin: 16px 0;
}
.import-controls {
  align-items: center;
  gap: 12px;
}
.file-input {
  font: inherit;
}
.check-inline {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  color: var(--muted);
}
.pending-tip {
  margin: 8px 0 0;
  font-size: 13px;
  color: #9a6a1f;
}
.badge {
  display: inline-block;
  background: #e6ede7;
  border-radius: 999px;
  padding: 2px 10px;
  font-size: 12px;
  white-space: nowrap;
}
.merge-list,
.trace-list {
  margin: 0;
  padding-left: 16px;
  font-size: 12px;
}
.reconcile-msg {
  font-size: 13px;
}
.ok-text {
  color: #175849;
}
h3 {
  margin: 18px 0 10px;
}
</style>
