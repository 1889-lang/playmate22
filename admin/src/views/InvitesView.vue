<template>
  <el-card shadow="never">
    <div class="page-header">
      <h2>邀请记录</h2>
      <span class="hint">
        只读：好友成功注册并完成邀请绑定后立即发奖，邀请人与被邀请人双方各得 3 天会员，无打卡门槛；
        邀请奖励不设每月次数上限，「已跳过」仅来自历史遗留记录
      </span>
    </div>

    <div class="toolbar">
      <el-select v-model="query.status" placeholder="任务状态" clearable style="width: 130px">
        <el-option label="进行中" value="pending" />
        <el-option label="已完成" value="completed" />
        <el-option label="已过期" value="expired" />
      </el-select>
      <el-input v-model="query.inviterId" placeholder="邀请人 ID" clearable style="width: 200px" />
      <el-input v-model="query.inviteeId" placeholder="被邀请人 ID" clearable style="width: 200px" />
      <el-date-picker
        v-model="query.dateFrom"
        type="date"
        placeholder="绑定起始日"
        value-format="YYYY-MM-DD"
        style="width: 150px"
      />
      <el-date-picker
        v-model="query.dateTo"
        type="date"
        placeholder="绑定截止日"
        value-format="YYYY-MM-DD"
        style="width: 150px"
      />
      <el-checkbox v-model="query.anomaly" label="只看异常" />
      <el-button type="primary" @click="search">查询</el-button>
      <el-button @click="reset">重置</el-button>
      <el-button @click="openRewards()">奖励流水</el-button>
    </div>

    <ApiStateAlert :state="state" :message="message" />

    <el-table v-loading="state === 'loading'" :data="rows" border>
      <el-table-column prop="inviteCode" label="邀请码" width="110" />
      <el-table-column label="邀请人" min-width="170" show-overflow-tooltip>
        <template #default="{ row }">
          <span>{{ row.inviter ? row.inviter.id : row.inviterId }}</span>
        </template>
      </el-table-column>
      <el-table-column label="被邀请人" min-width="170" show-overflow-tooltip>
        <template #default="{ row }">
          <span>{{ row.invitee ? row.invitee.id : row.inviteeId }}</span>
        </template>
      </el-table-column>
      <el-table-column label="绑定时间" width="165">
        <template #default="{ row }">
          <span>{{ formatDateTime(row.boundAt) }}</span>
        </template>
      </el-table-column>
      <el-table-column label="任务截止(历史)" width="165">
        <template #default="{ row }">
          <span>{{ formatDateTime(row.deadlineAt) }}</span>
        </template>
      </el-table-column>
      <el-table-column label="奖励天数" width="100" align="center">
        <template #default="{ row }">
          <span>3 天</span>
        </template>
      </el-table-column>
      <el-table-column label="任务状态" width="95" align="center">
        <template #default="{ row }">
          <el-tag v-if="row.status === 'completed'" type="success">已完成</el-tag>
          <el-tag v-else-if="row.status === 'expired'" type="info">已过期</el-tag>
          <el-tag v-else type="warning">进行中</el-tag>
        </template>
      </el-table-column>
      <el-table-column label="奖励发放" min-width="220">
        <template #default="{ row }">
          <span v-if="row.status !== 'completed'">—</span>
          <span v-else-if="row.inviterRewarded && row.inviteeRewarded" class="reward-ok">
            双方各得 3 天
          </span>
          <span v-else-if="row.inviteeRewarded && !row.inviterRewarded" class="reward-skip">
            新人已发；邀请人未发（{{ skipReasonText(row.inviterSkipReason) }}）
          </span>
          <span v-else-if="row.inviterRewarded && !row.inviteeRewarded" class="reward-warn">
            邀请人已发；新人未发（待补偿）
          </span>
          <span v-else class="reward-warn">均未发放（{{ row.rewardState }}）</span>
        </template>
      </el-table-column>
      <el-table-column label="发奖时间" width="165">
        <template #default="{ row }">
          <span>{{ row.rewardedAt ? formatDateTime(row.rewardedAt) : '—' }}</span>
        </template>
      </el-table-column>
      <el-table-column label="操作" width="100" fixed="right">
        <template #default="{ row }">
          <el-button link type="primary" @click="openRewards(row.id)">发放记录</el-button>
        </template>
      </el-table-column>
      <template #empty>
        <el-empty description="暂无邀请记录" :image-size="80" />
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

  <el-drawer v-model="rewardDrawer" title="奖励发放流水" size="62%">
    <div class="toolbar">
      <el-input
        v-model="rewardQuery.userId"
        placeholder="按用户 ID 筛选"
        clearable
        style="width: 220px"
      />
      <el-select v-model="rewardQuery.role" placeholder="角色" clearable style="width: 130px">
        <el-option label="邀请人" value="inviter" />
        <el-option label="被邀请人" value="invitee" />
      </el-select>
      <el-button type="primary" @click="searchRewards">查询</el-button>
      <el-button @click="resetRewards">重置</el-button>
      <span v-if="rewardFilterRecord" class="hint">当前只看邀请记录 {{ rewardFilterRecord }}</span>
    </div>

    <ApiStateAlert :state="rewardState" :message="rewardMessage" />

    <el-table v-loading="rewardState === 'loading'" :data="rewardRows" border size="small">
      <el-table-column label="用户" min-width="180" show-overflow-tooltip>
        <template #default="{ row }">
          <span>{{ row.userId }}</span>
        </template>
      </el-table-column>
      <el-table-column label="角色" width="100" align="center">
        <template #default="{ row }">
          <el-tag v-if="row.role === 'inviter'" type="success" size="small">邀请人</el-tag>
          <el-tag v-else-if="row.role === 'invitee'" type="warning" size="small">被邀请人</el-tag>
          <span v-else>—</span>
        </template>
      </el-table-column>
      <el-table-column label="天数" width="80" align="center">
        <template #default="{ row }">{{ row.days }}</template>
      </el-table-column>
      <el-table-column label="发放前到期" width="165">
        <template #default="{ row }">
          <span>{{ row.beforeExpireAt ? formatDateTime(row.beforeExpireAt) : '无会员' }}</span>
        </template>
      </el-table-column>
      <el-table-column label="发放后到期" width="165">
        <template #default="{ row }">
          <span>{{ formatDateTime(row.afterExpireAt) }}</span>
        </template>
      </el-table-column>
      <el-table-column label="发放时间" width="165">
        <template #default="{ row }">
          <span>{{ formatDateTime(row.createdAt) }}</span>
        </template>
      </el-table-column>
      <el-table-column label="邀请记录" min-width="160" show-overflow-tooltip>
        <template #default="{ row }">
          <span>{{ row.relatedRecordId }}</span>
        </template>
      </el-table-column>
      <template #empty>
        <el-empty description="暂无发放记录" :image-size="70" />
      </template>
    </el-table>

    <el-pagination
      class="pager"
      layout="total, prev, pager, next"
      :total="rewardTotal"
      :current-page="rewardPage"
      :page-size="rewardPageSize"
      @current-change="changeRewardPage"
    />
  </el-drawer>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue';
import ApiStateAlert from '@/components/ApiStateAlert.vue';
import { listInvites, listInviteRewards, type InviteRewardRow } from '@/api/modules';
import { usePagedList } from '@/composables/usePagedList';
import { formatDateTime } from '@/utils/format';

const { rows, total, page, pageSize, state, message, query, load, search, reset, changePage } =
  usePagedList(listInvites, {
    status: '',
    inviterId: '',
    inviteeId: '',
    dateFrom: '',
    dateTo: '',
  });

/* ---------- 奖励流水抽屉 ---------- */
const rewardDrawer = ref(false);
const rewardRows = ref<InviteRewardRow[]>([]);
const rewardTotal = ref(0);
const rewardPage = ref(1);
const rewardPageSize = ref(20);
const rewardState = ref<'loading' | 'ok' | 'error'>('loading');
const rewardMessage = ref('');
const rewardQuery = ref<{ userId: string; role: string }>({ userId: '', role: '' });
const rewardFilterRecord = ref('');

async function loadRewards(): Promise<void> {
  rewardState.value = 'loading';
  rewardMessage.value = '';
  try {
    const result = await listInviteRewards({
      userId: rewardQuery.value.userId || undefined,
      role: rewardQuery.value.role || undefined,
      relatedRecordId: rewardFilterRecord.value || undefined,
      page: rewardPage.value,
      pageSize: rewardPageSize.value,
    });
    rewardRows.value = result.items ?? [];
    rewardTotal.value = result.total ?? 0;
    rewardState.value = 'ok';
  } catch (error) {
    rewardRows.value = [];
    rewardTotal.value = 0;
    rewardState.value = 'error';
    rewardMessage.value = error instanceof Error ? error.message : '加载失败';
  }
}

function openRewards(recordId?: string): void {
  rewardFilterRecord.value = recordId ?? '';
  rewardPage.value = 1;
  rewardDrawer.value = true;
  void loadRewards();
}

function searchRewards(): void {
  rewardPage.value = 1;
  void loadRewards();
}

function resetRewards(): void {
  rewardQuery.value = { userId: '', role: '' };
  rewardFilterRecord.value = '';
  rewardPage.value = 1;
  void loadRewards();
}

function changeRewardPage(next: number): void {
  rewardPage.value = next;
  void loadRewards();
}

function skipReasonText(reason: string | null): string {
  // 历史遗留原因：2026-11-18 起已取消每月 3 次上限，新记录不再产生
  if (reason === 'monthly_limit') return '历史：旧规则月度上限（已取消）';
  return reason || '未知原因';
}

onMounted(() => {
  void load();
});
</script>

<style scoped>
.pager {
  margin-top: 16px;
  justify-content: flex-end;
}

.toolbar {
  flex-wrap: wrap;
  gap: 8px;
}

.reward-ok {
  color: var(--el-color-success);
}

.reward-skip {
  color: var(--el-color-warning);
}

.reward-warn {
  color: var(--el-color-danger);
}
</style>
