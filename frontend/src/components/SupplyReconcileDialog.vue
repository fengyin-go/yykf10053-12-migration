<template>
  <div v-if="open" class="modal-backdrop" data-testid="reconcile-modal">
    <form class="modal reconcile-modal" @submit.prevent="submit">
      <h3>补给核对（凭据对照领料来源）</h3>

      <label class="create-field">
        <span>装备消耗待办</span>
        <select v-model="form.supplyId" data-testid="reconcile-supply" required>
          <option value="" disabled>请选择待核对的装备消耗记录</option>
          <option v-for="row in supplyRows" :key="row.id" :value="Number(row.id)">
            {{ row['消耗编号'] }}｜{{ row['装备名称'] }}｜数量 {{ row['消耗数量'] }}
            <template v-if="row['补给凭据编号']">（已核对：{{ row['补给凭据编号'] }}）</template>
          </option>
        </select>
      </label>

      <label class="create-field">
        <span>车辆编号</span>
        <input v-model="form.vehicleNo" data-testid="reconcile-vehicle" required placeholder="如 V8" />
      </label>
      <label class="create-field">
        <span>检查日期</span>
        <input v-model="form.inspectDate" data-testid="reconcile-date" required placeholder="如 2026-12-03" />
      </label>
      <label class="create-field">
        <span>补给对照凭据编号</span>
        <input v-model="form.receiptNo" data-testid="reconcile-receipt" required placeholder="如 REC-2026-1203-01" />
      </label>

      <label class="create-field check-field">
        <input v-model="form.independent" type="checkbox" data-testid="reconcile-independent" />
        <span>这是同车另一次独立车检，允许另办领料（各自持有凭据、分别回查）</span>
      </label>

      <div v-if="candidates.length" class="candidate-box" data-testid="reconcile-candidates">
        <strong>候选车检（同车同日，按导入时间倒序）：</strong>
        <ul>
          <li v-for="item in candidates" :key="item.recordId">
            {{ item.recordId }}｜第 {{ item.sequence }} 次｜{{ item.format }}｜来源 {{ item.sourceFile }}
            ｜里程原值「{{ item.mileage }}」
            <button class="link" type="button" @click="pick(item.recordId)">采用此车检</button>
          </li>
        </ul>
      </div>

      <div v-if="trace.links.length" class="trace-box" data-testid="reconcile-trace">
        <strong>该领料已有关联（回查实际来源）：</strong>
        <ul>
          <li v-for="(link, idx) in trace.links" :key="idx">
            凭据 {{ link.receiptNo }} → 车检 {{ link.inspectionRecordId }}
            （{{ link.format }}/{{ link.sourceFile }}）{{ link.independent ? '｜独立车检' : '' }}
          </li>
        </ul>
      </div>

      <p v-if="message" :class="['reconcile-msg', ok ? 'ok-text' : 'error-text']" data-testid="reconcile-message">
        {{ message }}
      </p>

      <div class="page-actions">
        <button class="btn" type="button" @click="emit('close')">关闭</button>
        <button class="btn" type="button" data-testid="reconcile-query" @click="loadCandidates">查询候选车检</button>
        <button class="btn primary" data-testid="reconcile-submit" type="submit">核对并回写待办</button>
      </div>
    </form>
  </div>
</template>

<script setup lang="ts">
import { reactive, ref, watch } from 'vue'

import { listRows } from '@/data/local-store'
import { listInspections } from '@/data/inspection-store'
import { reconcileSupply, traceSupply, type SupplyTrace } from '@/api/inspection-service'
import type { EntryRow } from '@/data/types'

const props = defineProps<{
  open: boolean
  prefill?: { supplyId?: number; vehicleNo?: string; inspectDate?: string }
}>()
const emit = defineEmits<{
  (e: 'close'): void
  (e: 'done'): void
}>()

const supplyRows = ref<EntryRow[]>([])
const form = reactive({
  supplyId: '' as number | '',
  vehicleNo: '',
  inspectDate: '',
  receiptNo: '',
  independent: false,
  inspectionId: '',
})
const candidates = ref(listInspections())
const message = ref('')
const ok = ref(false)
const trace = ref<SupplyTrace>({ supplyId: 0, supplyNo: '', links: [] })

watch(
  () => props.open,
  (open) => {
    if (!open) return
    supplyRows.value = listRows('supply')
    form.supplyId = props.prefill?.supplyId ?? ''
    form.vehicleNo = props.prefill?.vehicleNo ?? ''
    form.inspectDate = props.prefill?.inspectDate ?? ''
    form.receiptNo = ''
    form.independent = false
    form.inspectionId = ''
    message.value = ''
    ok.value = false
    trace.value = { supplyId: 0, supplyNo: '', links: [] }
    loadCandidates()
  },
)

watch(
  () => form.supplyId,
  (id) => {
    if (id === '') {
      trace.value = { supplyId: 0, supplyNo: '', links: [] }
      return
    }
    trace.value = traceSupply(Number(id))
  },
)

function loadCandidates() {
  const all = listInspections()
  candidates.value =
    form.vehicleNo && form.inspectDate
      ? all.filter(
          (item) =>
            item.vehicleNo === form.vehicleNo.trim() &&
            item.inspectDate === form.inspectDate.trim(),
        )
      : all
  form.inspectionId = ''
}

function pick(recordId: string) {
  form.inspectionId = recordId
  message.value = `已选择车检 ${recordId} 作为本次核对目标`
  ok.value = true
}

function submit() {
  if (form.supplyId === '') {
    message.value = '请先选择装备消耗待办记录'
    ok.value = false
    return
  }
  const result = reconcileSupply({
    supplyId: Number(form.supplyId),
    vehicleNo: form.vehicleNo,
    inspectDate: form.inspectDate,
    receiptNo: form.receiptNo,
    independent: form.independent,
    inspectionId: form.inspectionId || undefined,
  })
  message.value = result.message
  ok.value = result.ok
  if (result.ok) {
    supplyRows.value = listRows('supply')
    trace.value = traceSupply(Number(form.supplyId))
    emit('done')
  }
}
</script>

<style scoped>
.reconcile-modal {
  width: min(640px, 100%);
}
.check-field {
  display: flex;
  align-items: center;
  gap: 8px;
}
.check-field input {
  width: auto;
}
.candidate-box,
.trace-box {
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px 12px;
  margin-bottom: 10px;
  background: #f8faf8;
  font-size: 13px;
}
.candidate-box ul,
.trace-box ul {
  margin: 6px 0 0;
  padding-left: 18px;
}
.candidate-box li {
  margin-bottom: 4px;
}
.reconcile-msg {
  font-size: 13px;
}
.ok-text {
  color: #175849;
}
select {
  width: 100%;
  border: 1px solid #9eafa4;
  border-radius: 6px;
  padding: 8px;
  font: inherit;
}
</style>
