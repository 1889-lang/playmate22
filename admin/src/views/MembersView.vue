<template>
  <el-card shadow="never">
    <div class="page-header">
      <h2>会员管理</h2>
      <span class="hint">
        会员状态以权益记录为准（周卡/月卡/年卡按天数发放，顺延不覆盖）；来源：payment=支付、redeem=兑换码、invite=邀请奖励、admin=后台授权
      </span>
    </div>

    <div class="toolbar">
      <el-input
        v-model="query.keyword"
        placeholder="按用户 ID / openid 搜索"
        clearable
        style="width: 260px"
        @keyup.enter="search"
        @clear="search"
      />
      <el-select v-model="query.memberStatus" placeholder="会员状态" clearable style="width: 160px" @change="search">
        <el-option label="有效会员" value="active" />
        <el-option label="已过期" value="expired" />
        <el-option label="从未开通" value="none" />
      </el-select>
      <el-button type="primary" @click="search">查询</el-button>
      <el-button @click="reset">重置</el-button>
    </div>

    <ApiStateAlert :state="state" :message="message" />

    <el-table v-loading="state === 'loading'" :data="rows" border @row-click="openDetail">
      <el-table-column prop="userId" label="用户 ID" min-width="200" show-overflow-tooltip />
      <el-table-column prop="openId" label="微信 openid" min-width="180" show-overflow-tooltip />
      <el-table-column label="会员状态" width="110" align="center">
        <template #default="{ row }">
          <el-tag v-if="row.isActiveMember" type="success" size="small">有效会员</el-tag>
          <el-tag v-else-if="row.membershipExpiresAt" type="info" size="small">已过期</el-tag>
          <el-tag v-else type="info" size="small" effect="plain">未开通</el-tag>
        </template>
      </el-table-column>
      <el-table-column label="开始时间" width="150">
        <template #default="{ row }">{{ row.membershipStartsAt ? formatDateTime(row.membershipStartsAt) : '—' }}</template>
      </el-table-column>
      <el-table-column label="到期时间" width="150">
        <template #default="{ row }">{{ row.membershipExpiresAt ? formatDateTime(row.membershipExpiresAt) : '—' }}</template>
      </el-table-column>
      <el-table-column label="来源" width="110" align="center">
        <template #default="{ row }">{{ sourceLabel(row.membershipSource) }}</template>
      </el-table-column>
      <el-table-column label="累计发放" width="130" align="center">
        <template #default="{ row }">
          <span v-if="row.grantCount > 0">{{ row.grantCount }} 次 / {{ row.totalGrantDays }} 天</span>
          <span v-else>—</span>
        </template>
      </el-table-column>
      <el-table-column label="最近发放" width="150">
        <template #default="{ row }">{{ row.lastGrantAt ? formatDateTime(row.lastGrantAt) : '—' }}</template>
      </el-table-column>
      <el-table-column label="操作" width="130" fixed="right">
        <template #default="{ row }">
          <el-button link type="primary" size="small" @click.stop="openDetail(row)">详情</el-button>
          <el-button
            v-if="isSuperAdmin"
            link
            type="warning"
            size="small"
            @click.stop="openCompensate(row)"
          >人工补偿</el-button>
        </template>
      </el-table-column>
      <template #empty>
        <el-empty description="暂无用户数据" :image-size="80" />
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

  <!-- 会员详情抽屉：权益记录 + 发放流水 -->
  <el-drawer v-model="detailVisible" title="会员详情" size="640px">
    <template v-if="detail">
      <el-descriptions :column="2" border size="small" class="detail-block">
        <el-descriptions-item label="用户 ID" :span="2">{{ detail.user.id }}</el-descriptions-item>
        <el-descriptions-item label="openid" :span="2">{{ detail.user.openId }}</el-descriptions-item>
        <el-descriptions-item label="用户状态">
          {{ detail.user.status === 'active' ? '正常' : '已禁用' }}
        </el-descriptions-item>
        <el-descriptions-item label="注册时间">{{ formatDateTime(detail.user.createdAt) }}</el-descriptions-item>
      </el-descriptions>

      <h4 class="section-title">权益记录（{{ detail.entitlements.length }}）</h4>
      <el-table :data="detail.entitlements" border size="small">
        <el-table-column label="类型" width="80" align="center">
          <template #default="{ row }">{{ row.type === 'membership' ? '会员' : '单主题' }}</template>
        </el-table-column>
        <el-table-column label="来源" width="90" align="center">
          <template #default="{ row }">{{ sourceLabel(row.source) }}</template>
        </el-table-column>
        <el-table-column label="状态" width="80" align="center">
          <template #default="{ row }">
            <el-tag :type="row.status === 'active' ? 'success' : 'info'" size="small">
              {{ row.status === 'active' ? '有效' : '失效' }}
            </el-tag>
          </template>
        </el-table-column>
        <el-table-column label="生效" width="140">
          <template #default="{ row }">{{ formatDateTime(row.startsAt) }}</template>
        </el-table-column>
        <el-table-column label="到期" width="140">
          <template #default="{ row }">{{ row.expiresAt ? formatDateTime(row.expiresAt) : '永久' }}</template>
        </el-table-column>
        <template #empty>
          <el-empty description="暂无权益记录" :image-size="60" />
        </template>
      </el-table>

      <h4 class="section-title">会员发放流水（{{ detail.grants.length }}）</h4>
      <el-table :data="detail.grants" border size="small">
        <el-table-column label="来源" width="90" align="center">
          <template #default="{ row }">{{ grantSourceLabel(row.source, row.role) }}</template>
        </el-table-column>
        <el-table-column label="天数" width="70" align="center">
          <template #default="{ row }">{{ row.days }} 天</template>
        </el-table-column>
        <el-table-column label="关联记录" min-width="180" show-overflow-tooltip>
          <template #default="{ row }">{{ row.relatedRecordId }}</template>
        </el-table-column>
        <el-table-column label="发放后到期" width="140">
          <template #default="{ row }">{{ formatDateTime(row.afterExpireAt) }}</template>
        </el-table-column>
        <el-table-column label="时间" width="140">
          <template #default="{ row }">{{ formatDateTime(row.createdAt) }}</template>
        </el-table-column>
        <template #empty>
          <el-empty description="暂无发放流水" :image-size="60" />
        </template>
      </el-table>
    </template>
  </el-drawer>

  <!-- 人工补偿对话框（仅 super_admin 可见） -->
  <el-dialog v-model="compensateVisible" title="人工补偿（未接入实际发放）" width="480px" :close-on-click-modal="false">
    <el-alert type="warning" :closable="false" class="result-alert">
      当前阶段人工补偿仅做权限校验与操作审计，不会实际发放任何会员权益；实际发放需先完成权益来源枚举扩展与数据库迁移评审。
    </el-alert>
    <el-form label-width="90px">
      <el-form-item label="用户 ID">
        <el-input :model-value="compensateUserId" disabled />
      </el-form-item>
      <el-form-item label="补偿天数">
        <el-input-number v-model="compensateForm.days" :min="1" :max="3650" />
      </el-form-item>
      <el-form-item label="补偿原因">
        <el-input v-model="compensateForm.reason" type="textarea" :rows="3" maxlength="200" show-word-limit placeholder="必填，将记入审计日志" />
      </el-form-item>
    </el-form>
    <template #footer>
      <el-button @click="compensateVisible = false">取消</el-button>
      <el-button type="warning" :loading="compensating" @click="onCompensate">提交（仅审计）</el-button>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { ElMessage } from 'element-plus';
import ApiStateAlert from '@/components/ApiStateAlert.vue';
import {
  compensateMember,
  fetchMemberDetail,
  listMembers,
  type MemberDetail,
  type MemberRow,
} from '@/api/modules';
import { usePagedList } from '@/composables/usePagedList';
import { getAdminRole } from '@/stores/auth';
import { formatDateTime } from '@/utils/format';

const { rows, total, page, pageSize, state, message, query, load, search, reset, changePage } =
  usePagedList(listMembers, { keyword: '', memberStatus: '' });

const isSuperAdmin = computed(() => getAdminRole() === 'super_admin');

onMounted(() => {
  void load();
});

function sourceLabel(source: string | null): string {
  const map: Record<string, string> = {
    payment: '支付',
    redeem: '兑换码',
    invite: '邀请奖励',
    admin: '后台授权',
    purchase: '购买',
  };
  return source ? (map[source] ?? source) : '—';
}

function grantSourceLabel(source: string, role: string | null): string {
  if (source === 'invite') return role === 'invitee' ? '邀请(被邀方)' : '邀请(邀请人)';
  return sourceLabel(source);
}

/* ---------------- 详情抽屉 ---------------- */

const detailVisible = ref(false);
const detail = ref<MemberDetail | null>(null);

async function openDetail(row: MemberRow): Promise<void> {
  detail.value = null;
  detailVisible.value = true;
  try {
    detail.value = await fetchMemberDetail(row.userId);
  } catch {
    detailVisible.value = false;
    ElMessage.error('会员详情加载失败，请稍后重试');
  }
}

/* ---------------- 人工补偿（仅审计，不实际发放） ---------------- */

const compensateVisible = ref(false);
const compensating = ref(false);
const compensateUserId = ref('');
const compensateForm = reactive({ days: 7, reason: '' });

function openCompensate(row: MemberRow): void {
  compensateUserId.value = row.userId;
  compensateForm.days = 7;
  compensateForm.reason = '';
  compensateVisible.value = true;
}

async function onCompensate(): Promise<void> {
  if (!compensateForm.reason.trim()) {
    ElMessage.warning('请填写补偿原因（将记入审计日志）');
    return;
  }
  compensating.value = true;
  try {
    const result = await compensateMember(compensateUserId.value, {
      days: compensateForm.days,
      reason: compensateForm.reason.trim(),
    });
    compensateVisible.value = false;
    ElMessage.info(`${result.message}（未发放任何权益）`);
  } catch (error) {
    // 后端拒绝（权限/开关）时展示明确原因；操作已由后端审计
    if (error instanceof Error) ElMessage.warning(error.message);
  } finally {
    compensating.value = false;
  }
}
</script>

<style scoped>
.pager {
  margin-top: 16px;
  justify-content: flex-end;
}

.detail-block {
  margin-bottom: 16px;
}

.section-title {
  margin: 16px 0 8px;
  font-size: 14px;
  color: var(--el-text-color-primary);
}

.result-alert {
  margin-bottom: 12px;
}
</style>
