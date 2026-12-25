<template>
  <el-card shadow="never">
    <div class="page-header">
      <h2>兑换码</h2>
      <span class="hint">
        单人单码单次；兑换成功后按天数顺延会员有效期（来源 redeem）。明文码只在生成时返回一次，请立即导出保存
      </span>
    </div>

    <div class="toolbar">
      <el-select v-model="query.status" placeholder="状态" clearable style="width: 140px" @change="search">
        <el-option label="可兑换" value="active" />
        <el-option label="已使用" value="used" />
        <el-option label="已停用" value="disabled" />
      </el-select>
      <el-input v-model="query.batch" placeholder="批次" clearable style="width: 160px" @keyup.enter="search" />
      <el-input v-model="query.code" placeholder="完整兑换码" clearable style="width: 220px" @keyup.enter="search" />
      <el-button type="primary" @click="search">查询</el-button>
      <el-button @click="reset">重置</el-button>
      <el-button type="success" @click="openCreate">生成兑换码</el-button>
      <el-button :loading="exporting" @click="onExport">导出 CSV</el-button>
      <el-button @click="openBatches">批次汇总</el-button>
      <el-button @click="openRedemptions">核销记录</el-button>
    </div>

    <ApiStateAlert :state="state" :message="message" />

    <el-table v-loading="state === 'loading'" :data="rows" border>
      <el-table-column prop="code" label="兑换码" min-width="180" show-overflow-tooltip />
      <el-table-column label="天数" width="90" align="center">
        <template #default="{ row }">{{ row.days }} 天</template>
      </el-table-column>
      <el-table-column label="状态" width="100" align="center">
        <template #default="{ row }">
          <el-tag v-if="row.status === 'active'" type="success">可兑换</el-tag>
          <el-tag v-else-if="row.status === 'used'" type="info">已核销</el-tag>
          <el-tag v-else type="danger">已作废</el-tag>
        </template>
      </el-table-column>
      <el-table-column prop="batch" label="批次" width="140" show-overflow-tooltip>
        <template #default="{ row }">{{ row.batch || '—' }}</template>
      </el-table-column>
      <el-table-column prop="note" label="备注" min-width="160" show-overflow-tooltip>
        <template #default="{ row }">{{ row.note || '—' }}</template>
      </el-table-column>
      <el-table-column prop="usedBy" label="兑换用户" width="170" show-overflow-tooltip>
        <template #default="{ row }">{{ row.usedBy || '—' }}</template>
      </el-table-column>
      <el-table-column label="兑换时间" width="180">
        <template #default="{ row }">{{ row.usedAt ? formatDateTime(row.usedAt) : '—' }}</template>
      </el-table-column>
      <el-table-column label="创建时间" width="180">
        <template #default="{ row }">{{ formatDateTime(row.createdAt) }}</template>
      </el-table-column>
      <el-table-column label="操作" width="110" fixed="right">
        <template #default="{ row }">
          <el-button
            v-if="row.status === 'active'"
            type="danger"
            size="small"
            plain
            @click="onDisable(row)"
          >作废</el-button>
        </template>
      </el-table-column>
      <template #empty>
        <el-empty description="暂无兑换码" :image-size="80" />
      </template>
    </el-table>

    <el-pagination
      class="pager"
      layout="total, prev, pager, next"
      :total="total"
      :current-page="page"
      :page-size="pageSize"
      :disabled="state !== 'ok'"
      @current-change="changePage"
    />
  </el-card>

  <!-- 生成对话框 -->
  <el-dialog v-model="createVisible" title="生成兑换码" width="460px" :close-on-click-modal="false">
    <el-form label-width="90px">
      <el-form-item label="数量">
        <el-input-number v-model="createForm.count" :min="1" :max="200" />
      </el-form-item>
      <el-form-item label="会员天数">
        <el-input-number v-model="createForm.days" :min="1" :max="3650" />
      </el-form-item>
      <el-form-item label="批次">
        <el-input v-model="createForm.batch" placeholder="如 spring-2026" maxlength="64" />
      </el-form-item>
      <el-form-item label="备注">
        <el-input v-model="createForm.note" placeholder="用途、发放对象等" maxlength="128" />
      </el-form-item>
    </el-form>
    <template #footer>
      <el-button @click="createVisible = false">取消</el-button>
      <el-button type="primary" :loading="creating" @click="onCreate">生成</el-button>
    </template>
  </el-dialog>

  <!-- 生成结果（明文码只出现这一次） -->
  <el-dialog v-model="resultVisible" title="生成成功 · 请立即保存" width="560px" :close-on-click-modal="false">
    <el-alert type="warning" :closable="false" class="result-alert">
      明文码只在本次返回，关闭后无法再次查看；请复制保存或导出后再关闭。
    </el-alert>
    <el-input type="textarea" :rows="Math.min(10, Math.max(3, batchResult.codes.length))" readonly :model-value="batchResult.codes.join('\n')" />
    <template #footer>
      <el-button @click="copyCodes">复制全部</el-button>
      <el-button @click="downloadBatchCodes">下载 CSV</el-button>
      <el-button type="primary" @click="resultVisible = false">我已保存，关闭</el-button>
    </template>
  </el-dialog>

  <!-- 批次汇总 -->
  <el-dialog v-model="batchesVisible" title="批次汇总" width="760px">
    <ApiStateAlert :state="batchesState" :message="batchesMessage" />
    <el-table v-loading="batchesState === 'loading'" :data="batchRows" border size="small">
      <el-table-column label="批次" min-width="140">
        <template #default="{ row }">{{ row.batch || '（未分批）' }}</template>
      </el-table-column>
      <el-table-column label="天数" width="80" align="center">
        <template #default="{ row }">{{ row.days }} 天</template>
      </el-table-column>
      <el-table-column prop="total" label="总数" width="80" align="center" />
      <el-table-column prop="active" label="可兑换" width="80" align="center" />
      <el-table-column prop="used" label="已核销" width="80" align="center" />
      <el-table-column prop="disabled" label="已作废" width="80" align="center" />
      <el-table-column label="最近生成" width="150">
        <template #default="{ row }">{{ row.lastCreatedAt ? formatDateTime(row.lastCreatedAt) : '—' }}</template>
      </el-table-column>
      <el-table-column label="操作" width="100" fixed="right">
        <template #default="{ row }">
          <el-button
            v-if="row.batch"
            link
            type="primary"
            size="small"
            @click="filterByBatch(row.batch)"
          >筛选</el-button>
        </template>
      </el-table-column>
      <template #empty>
        <el-empty description="暂无批次" :image-size="60" />
      </template>
    </el-table>
  </el-dialog>

  <!-- 核销记录（含权益发放流水） -->
  <el-dialog v-model="redemptionsVisible" title="核销记录 · 权益发放" width="880px" @open="loadRedemptions">
    <div class="toolbar">
      <el-input v-model="redemptionKeyword" placeholder="兑换码 / 用户 ID" clearable style="width: 240px" @keyup.enter="searchRedemptions" />
      <el-button type="primary" @click="searchRedemptions">查询</el-button>
    </div>
    <el-table v-loading="redemptionsLoading" :data="redemptionRows" border size="small">
      <el-table-column label="兑换码" min-width="160" show-overflow-tooltip>
        <template #default="{ row }">{{ row.code }}</template>
      </el-table-column>
      <el-table-column label="码天数" width="80" align="center">
        <template #default="{ row }">{{ row.days }} 天</template>
      </el-table-column>
      <el-table-column prop="usedBy" label="兑换用户" min-width="160" show-overflow-tooltip>
        <template #default="{ row }">{{ row.usedBy || '—' }}</template>
      </el-table-column>
      <el-table-column label="核销时间" width="150">
        <template #default="{ row }">{{ row.usedAt ? formatDateTime(row.usedAt) : '—' }}</template>
      </el-table-column>
      <el-table-column label="发放流水" width="220">
        <template #default="{ row }">
          <span v-if="row.grantDays !== null">发放 {{ row.grantDays }} 天</span>
          <el-tag v-else type="danger" size="small">无发放流水</el-tag>
        </template>
      </el-table-column>
      <el-table-column label="发放前到期" width="150">
        <template #default="{ row }">{{ row.beforeExpireAt ? formatDateTime(row.beforeExpireAt) : '（无会员）' }}</template>
      </el-table-column>
      <el-table-column label="发放后到期" width="150">
        <template #default="{ row }">{{ row.afterExpireAt ? formatDateTime(row.afterExpireAt) : '—' }}</template>
      </el-table-column>
      <template #empty>
        <el-empty description="暂无核销记录" :image-size="60" />
      </template>
    </el-table>
    <el-pagination
      class="pager"
      layout="total, prev, pager, next"
      :total="redemptionTotal"
      :current-page="redemptionPage"
      :page-size="redemptionPageSize"
      :disabled="redemptionsLoading"
      @current-change="changeRedemptionPage"
    />
  </el-dialog>
</template>

<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import ApiStateAlert from '@/components/ApiStateAlert.vue';
import {
  createRedeemBatch,
  disableRedeemCode,
  exportRedeemsCsv,
  listRedeemBatches,
  listRedemptions,
  listRedeems,
  type RedeemBatchRow,
  type RedeemRedemptionRow,
} from '@/api/modules';
import { usePagedList } from '@/composables/usePagedList';
import { formatDateTime } from '@/utils/format';

const { rows, total, page, pageSize, state, message, query, load, search, reset, changePage } =
  usePagedList(listRedeems, { status: '', batch: '', code: '' });

const createVisible = ref(false);
const creating = ref(false);
const resultVisible = ref(false);
const batchResult = reactive<{ codes: string[]; inserted: number; skipped: number }>({
  codes: [],
  inserted: 0,
  skipped: 0,
});
const createForm = reactive({ count: 10, days: 7, batch: '', note: '' });

onMounted(() => {
  void load();
});

function openCreate(): void {
  createForm.count = 10;
  createForm.days = 7;
  createForm.batch = '';
  createForm.note = '';
  createVisible.value = true;
}

async function onCreate(): Promise<void> {
  creating.value = true;
  try {
    const result = await createRedeemBatch({
      count: createForm.count,
      days: createForm.days,
      batch: createForm.batch || undefined,
      note: createForm.note || undefined,
    });
    batchResult.codes = result.codes;
    batchResult.inserted = result.inserted;
    batchResult.skipped = result.skipped;
    createVisible.value = false;
    resultVisible.value = true;
    void load();
  } catch (err) {
    ElMessage.error((err as Error)?.message || '生成兑换码失败，请稍后重试');
  } finally {
    creating.value = false;
  }
}

function copyCodes(): void {
  const text = batchResult.codes.join('\n');
  void navigator.clipboard
    .writeText(text)
    .then(() => ElMessage.success('已复制全部兑换码'))
    .catch(() => ElMessage.warning('复制失败，请手动选择文本复制'));
}

async function onDisable(row: { id: string; code: string }): Promise<void> {
  try {
    await ElMessageBox.confirm(`确认作废兑换码 ${row.code}？作废后任何人都无法兑换。`, '作废确认', {
      confirmButtonText: '作废',
      cancelButtonText: '取消',
      type: 'warning',
    });
  } catch {
    return;
  }
  try {
    await disableRedeemCode(row.id);
    ElMessage.success('已作废');
    void load();
  } catch (err) {
    ElMessage.error((err as Error)?.message || '作废兑换码失败，请稍后重试');
  }
}

/* ---------------- CSV 导出 ---------------- */

const exporting = ref(false);

async function onExport(): Promise<void> {
  exporting.value = true;
  try {
    await exportRedeemsCsv({
      status: query.value.status ? String(query.value.status) : undefined,
      batch: query.value.batch ? String(query.value.batch) : undefined,
      code: query.value.code ? String(query.value.code) : undefined,
    });
    ElMessage.success('已导出（与当前筛选一致，已核销/已作废码为打码展示）');
  } catch {
    ElMessage.error('导出失败，请稍后重试');
  } finally {
    exporting.value = false;
  }
}

/** 生成结果弹窗内的明文码 CSV（本地生成，含完整码） */
function downloadBatchCodes(): void {
  const lines = ['兑换码,天数,批次,备注'];
  for (const code of batchResult.codes) {
    lines.push([code, String(createForm.days), createForm.batch || '', createForm.note || ''].map(csvEscape).join(','));
  }
  const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `redeem-batch-${new Date().toISOString().slice(0, 10).replaceAll('-', '')}.csv`;
  link.click();
  URL.revokeObjectURL(url);
}

function csvEscape(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

/* ---------------- 批次汇总 ---------------- */

const batchesVisible = ref(false);
const batchesState = ref<'loading' | 'ok' | 'error'>('loading');
const batchesMessage = ref('');
const batchRows = ref<RedeemBatchRow[]>([]);

async function openBatches(): Promise<void> {
  batchesVisible.value = true;
  batchesState.value = 'loading';
  batchesMessage.value = '';
  try {
    const result = await listRedeemBatches();
    batchRows.value = result.items ?? [];
    batchesState.value = 'ok';
  } catch (error) {
    batchRows.value = [];
    batchesState.value = 'error';
    batchesMessage.value = error instanceof Error ? error.message : '加载失败，请稍后重试';
  }
}

function filterByBatch(batch: string): void {
  query.value.batch = batch;
  batchesVisible.value = false;
  search();
}

/* ---------------- 核销记录 ---------------- */

const redemptionsVisible = ref(false);
const redemptionsLoading = ref(false);
const redemptionRows = ref<RedeemRedemptionRow[]>([]);
const redemptionTotal = ref(0);
const redemptionPage = ref(1);
const redemptionPageSize = 20;
const redemptionKeyword = ref('');

function openRedemptions(): void {
  redemptionVisibleReset();
  redemptionsVisible.value = true;
}

function redemptionVisibleReset(): void {
  redemptionKeyword.value = '';
  redemptionPage.value = 1;
  redemptionRows.value = [];
  redemptionTotal.value = 0;
}

async function loadRedemptions(): Promise<void> {
  redemptionsLoading.value = true;
  try {
    const result = await listRedemptions({
      keyword: redemptionKeyword.value || undefined,
      page: redemptionPage.value,
      pageSize: redemptionPageSize,
    });
    redemptionRows.value = result.items ?? [];
    redemptionTotal.value = result.total ?? 0;
  } catch {
    redemptionRows.value = [];
    redemptionTotal.value = 0;
    ElMessage.error('核销记录加载失败，请稍后重试');
  } finally {
    redemptionsLoading.value = false;
  }
}

function searchRedemptions(): void {
  redemptionPage.value = 1;
  void loadRedemptions();
}

function changeRedemptionPage(next: number): void {
  redemptionPage.value = next;
  void loadRedemptions();
}
</script>

<style scoped>
.pager {
  margin-top: 16px;
  justify-content: flex-end;
}

.result-alert {
  margin-bottom: 12px;
}
</style>
