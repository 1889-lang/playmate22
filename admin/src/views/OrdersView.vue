<template>
  <el-card shadow="never">
    <div class="page-header">
      <h2>会员订单</h2>
      <span class="hint">
        只读：订单状态由服务端主动查单确认，「权益发放」独立追踪，失败会自动退避重试；后台不提供手动标记已支付/手动发货
      </span>
    </div>

    <div class="toolbar">
      <el-select v-model="query.productType" placeholder="订单类型" clearable style="width: 150px" @change="search">
        <el-option label="正式会员" value="formal" />
        <el-option label="体验会员（测试）" value="test" />
      </el-select>
      <el-select v-model="query.status" placeholder="订单状态" clearable style="width: 150px" @change="search">
        <el-option label="待支付" value="created" />
        <el-option label="已支付" value="paid" />
        <el-option label="已退款" value="refunded" />
        <el-option label="已关闭" value="closed" />
      </el-select>
      <el-select v-model="query.grantState" placeholder="发放状态" clearable style="width: 150px" @change="search">
        <el-option label="未到发放" value="none" />
        <el-option label="待发放" value="pending" />
        <el-option label="已发放" value="success" />
        <el-option label="发放失败" value="failed" />
      </el-select>
      <el-input v-model="query.orderNo" placeholder="订单号" clearable style="width: 220px" />
      <el-input v-model="query.userId" placeholder="用户 ID" clearable style="width: 200px" />
      <el-checkbox v-model="abnormalOnly" border>仅看异常</el-checkbox>
      <el-button type="primary" @click="search">查询</el-button>
      <el-button @click="reset">重置</el-button>
    </div>

    <ApiStateAlert :state="state" :message="message" />

    <el-table v-loading="state === 'loading'" :data="rows" border>
      <el-table-column prop="orderNo" label="订单号" width="230" show-overflow-tooltip />
      <el-table-column prop="userId" label="用户" min-width="180" show-overflow-tooltip />
      <el-table-column label="商品" min-width="150">
        <template #default="{ row }">
          <div class="product-cell">
            <span class="product-name">
              {{ row.productName || '—' }}
              <el-tag v-if="row.productType === 'test'" type="warning" size="small" effect="plain">体验</el-tag>
            </span>
            <span class="product-id">{{ row.productId || '' }}</span>
          </div>
        </template>
      </el-table-column>
      <el-table-column label="金额" width="120" align="right">
        <template #default="{ row }">
          <div class="amount-cell">
            <span>¥{{ row.amount }}</span>
            <span v-if="row.paidFee !== null" class="paid-fee">实付 ¥{{ (row.paidFee / 100).toFixed(2) }}</span>
          </div>
        </template>
      </el-table-column>
      <el-table-column label="会员天数" width="100" align="center">
        <template #default="{ row }">{{ row.vipDays }} 天</template>
      </el-table-column>
      <el-table-column label="订单状态" width="100" align="center">
        <template #default="{ row }">
          <el-tag v-if="row.status === 'paid'" type="success">已支付</el-tag>
          <el-tag v-else-if="row.status === 'refunded'" type="warning">已退款</el-tag>
          <el-tag v-else-if="row.status === 'closed'" type="info">已关闭</el-tag>
          <el-tag v-else type="warning">待支付</el-tag>
        </template>
      </el-table-column>
      <el-table-column label="支付时间" width="180">
        <template #default="{ row }">
          <span>{{ row.paidAt ? formatDateTime(row.paidAt) : '—' }}</span>
        </template>
      </el-table-column>
      <el-table-column label="权益发放" min-width="220">
        <template #default="{ row }">
          <div class="grant-cell">
            <el-tag v-if="row.grantState === 'success'" type="success" size="small">已发放</el-tag>
            <el-tag v-else-if="row.grantState === 'failed'" type="danger" size="small">发放失败（重试中）</el-tag>
            <el-tag v-else-if="row.grantState === 'pending'" type="warning" size="small">待发放</el-tag>
            <el-tag v-else type="info" size="small">未到发放</el-tag>
            <span v-if="row.grantAttempts > 0" class="attempts">尝试 {{ row.grantAttempts }} 次</span>
            <span v-if="row.grantError" class="grant-error">{{ row.grantError }}</span>
          </div>
        </template>
      </el-table-column>
      <el-table-column label="创建时间" width="180">
        <template #default="{ row }">
          <span>{{ formatDateTime(row.createdAt) }}</span>
        </template>
      </el-table-column>
      <el-table-column label="异常" width="140">
        <template #default="{ row }">
          <template v-if="row.abnormalFlags && row.abnormalFlags.length > 0">
            <el-tooltip :content="abnormalLabels(row.abnormalFlags)" placement="top">
              <el-tag type="danger" size="small">异常 ({{ row.abnormalFlags.length }})</el-tag>
            </el-tooltip>
          </template>
          <span v-else class="muted-cell">—</span>
        </template>
      </el-table-column>
      <el-table-column label="操作" width="90" fixed="right">
        <template #default="{ row }">
          <el-button link type="primary" size="small" @click="openDetail(row)">详情</el-button>
        </template>
      </el-table-column>
      <template #empty>
        <el-empty description="暂无会员订单" :image-size="80" />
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

  <!-- 订单详情抽屉：下单 / 支付 / 发放三段信息 -->
  <el-drawer v-model="detailVisible" title="订单详情" size="520px">
    <template v-if="detailRow">
      <el-descriptions :column="1" border size="small">
        <el-descriptions-item label="订单号">{{ detailRow.orderNo }}</el-descriptions-item>
        <el-descriptions-item label="用户 ID">{{ detailRow.userId }}</el-descriptions-item>
        <el-descriptions-item label="商品">
          {{ detailRow.productName || '—' }}
          （{{ detailRow.productId || '—' }}{{ detailRow.productType === 'test' ? ' · 体验' : '' }}）
        </el-descriptions-item>
        <el-descriptions-item label="会员天数">{{ detailRow.vipDays }} 天</el-descriptions-item>
        <el-descriptions-item label="订单金额">¥{{ detailRow.amount }}</el-descriptions-item>
        <el-descriptions-item label="实付金额">
          {{ detailRow.paidFee !== null ? `¥${(detailRow.paidFee / 100).toFixed(2)}` : '—' }}
        </el-descriptions-item>
        <el-descriptions-item label="订单状态">{{ orderStatusLabel(detailRow.status) }}</el-descriptions-item>
        <el-descriptions-item label="支付渠道">{{ detailRow.payChannel || '—' }}</el-descriptions-item>
        <el-descriptions-item label="微信交易号">{{ detailRow.transactionId || '—' }}</el-descriptions-item>
        <el-descriptions-item label="微信内部单号">{{ detailRow.wxOrderId || '—' }}</el-descriptions-item>
        <el-descriptions-item label="支付时间">
          {{ detailRow.paidAt ? formatDateTime(detailRow.paidAt) : '—' }}
        </el-descriptions-item>
        <el-descriptions-item label="权益发放">{{ grantLabel(detailRow) }}</el-descriptions-item>
        <el-descriptions-item v-if="detailRow.grantError" label="发放失败原因">
          {{ detailRow.grantError }}
        </el-descriptions-item>
        <el-descriptions-item label="创建时间">{{ formatDateTime(detailRow.createdAt) }}</el-descriptions-item>
        <el-descriptions-item label="异常识别">
          {{ detailRow.abnormalFlags.length > 0 ? abnormalLabels(detailRow.abnormalFlags) : '无' }}
        </el-descriptions-item>
      </el-descriptions>
      <el-alert
        v-if="detailRow.abnormalFlags.length > 0"
        type="warning"
        :closable="false"
        class="detail-alert"
        title="异常处理提示"
        :description="abnormalHint(detailRow)"
      />
    </template>
  </el-drawer>
</template>

<script setup lang="ts">
import { onMounted, ref, watch } from 'vue';
import ApiStateAlert from '@/components/ApiStateAlert.vue';
import { listOrders, type OrderRow } from '@/api/modules';
import { usePagedList } from '@/composables/usePagedList';
import { formatDateTime } from '@/utils/format';

const { rows, total, page, pageSize, state, message, query, load, search, reset, changePage } =
  usePagedList(listOrders, { productType: '', status: '', grantState: '', orderNo: '', userId: '', abnormal: '' });

const abnormalOnly = ref(false);
watch(abnormalOnly, () => {
  query.value.abnormal = abnormalOnly.value ? '1' : '';
  search();
});

onMounted(() => {
  void load();
});

/* ---------------- 异常识别 ---------------- */

const ABNORMAL_LABELS: Record<string, string> = {
  grant_failed: '权益发放失败',
  grant_delayed: '支付后超过1小时未发放',
  unpaid_overdue: '下单超过24小时未支付',
  fee_mismatch: '实付金额与订单金额不一致',
  refunded_with_grant: '已退款但权益未回收',
};

function abnormalLabels(flags: string[]): string {
  return flags.map((f) => ABNORMAL_LABELS[f] ?? f).join('；');
}

function abnormalHint(row: OrderRow): string {
  const hints: string[] = [];
  if (row.abnormalFlags.includes('grant_failed')) {
    hints.push('发放失败会按退避策略自动重试，可关注「发放失败原因」字段变化');
  }
  if (row.abnormalFlags.includes('grant_delayed')) {
    hints.push('支付成功但尚未发放，请等待发放链路处理，持续未发放需排查服务日志');
  }
  if (row.abnormalFlags.includes('unpaid_overdue')) {
    hints.push('长时间未支付，通常为用户放弃支付（订单会被支付链路关闭或保持占位）');
  }
  if (row.abnormalFlags.includes('fee_mismatch')) {
    hints.push('实付金额与订单金额不一致，需人工核对微信侧交易信息');
  }
  if (row.abnormalFlags.includes('refunded_with_grant')) {
    hints.push('订单已退款但权益未回收，需按运营流程处理会员时长');
  }
  return hints.join('\n') || '该订单命中异常规则，请人工核实';
}

/* ---------------- 详情抽屉 ---------------- */

const detailVisible = ref(false);
const detailRow = ref<OrderRow | null>(null);

function openDetail(row: OrderRow): void {
  detailRow.value = row;
  detailVisible.value = true;
}

function orderStatusLabel(status: string): string {
  const map: Record<string, string> = {
    created: '待支付',
    paid: '已支付',
    refunded: '已退款',
    closed: '已关闭',
  };
  return map[status] ?? status;
}

function grantLabel(row: OrderRow): string {
  const map: Record<string, string> = {
    none: '未到发放',
    pending: '待发放',
    success: '已发放',
    failed: '发放失败（重试中）',
  };
  const base = map[row.grantState] ?? row.grantState;
  const at = row.grantedAt ? `（${formatDateTime(row.grantedAt)}）` : '';
  return `${base}${at}`;
}
</script>

<style scoped>
.pager {
  margin-top: 16px;
  justify-content: flex-end;
}

.product-cell,
.amount-cell,
.grant-cell {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.product-id {
  color: var(--el-text-color-secondary);
  font-size: 12px;
}

.product-name {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.paid-fee {
  color: var(--el-text-color-secondary);
  font-size: 12px;
}

.attempts {
  color: var(--el-text-color-secondary);
  font-size: 12px;
}

.grant-error {
  color: var(--el-color-danger);
  font-size: 12px;
  word-break: break-all;
}

.muted-cell {
  color: var(--el-text-color-placeholder);
}

.detail-alert {
  margin-top: 16px;
  white-space: pre-line;
}
</style>
