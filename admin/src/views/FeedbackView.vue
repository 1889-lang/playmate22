<template>
  <el-card shadow="never">
    <div class="page-header">
      <h2>用户反馈</h2>
      <span class="hint">查看用户提交的意见与建议，跟踪反馈处理状态。</span>
    </div>

    <div class="toolbar">
      <el-select
        v-model="query.status"
        placeholder="处理状态"
        clearable
        style="width: 160px"
        @change="search"
      >
        <el-option label="待处理" value="pending" />
        <el-option label="处理中" value="processing" />
        <el-option label="已解决" value="resolved" />
        <el-option label="已关闭" value="closed" />
      </el-select>
      <el-select
        v-model="query.type"
        placeholder="反馈类型"
        clearable
        style="width: 160px"
        @change="search"
      >
        <el-option label="功能异常" value="bug" />
        <el-option label="内容问题" value="content" />
        <el-option label="产品建议" value="suggestion" />
        <el-option label="其他" value="other" />
      </el-select>
      <el-input
        v-model="query.userId"
        placeholder="按用户 ID 精确查询"
        clearable
        style="width: 220px"
        @keyup.enter="search"
        @clear="search"
      />
      <el-button type="primary" @click="search">查询</el-button>
      <el-button @click="reset">重置</el-button>
    </div>

    <ApiStateAlert :state="state" :message="message" />

    <el-table v-loading="state === 'loading'" :data="rows" border>
      <el-table-column label="类型" width="110">
        <template #default="{ row }">
          <el-tag size="small">{{ feedbackTypeLabel(row.type) }}</el-tag>
        </template>
      </el-table-column>
      <el-table-column prop="content" label="反馈内容" min-width="260" show-overflow-tooltip />
      <el-table-column label="提交用户" width="170">
        <template #default="{ row }">
          <span v-if="row.userId">{{ row.userId }}</span>
          <span v-else class="muted">匿名</span>
        </template>
      </el-table-column>
      <el-table-column label="处理状态" width="110">
        <template #default="{ row }">
          <el-tag :type="feedbackStatusType(row.status)" size="small">
            {{ feedbackStatusLabel(row.status) }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column label="处理人" width="170">
        <template #default="{ row }">
          <span v-if="row.handledByAdminId">{{ row.handledByAdminId }}</span>
          <span v-else class="muted">—</span>
        </template>
      </el-table-column>
      <el-table-column label="处理时间" width="190">
        <template #default="{ row }">
          <span>{{ formatDateTime(row.handledAt) }}</span>
        </template>
      </el-table-column>
      <el-table-column label="提交时间" width="190">
        <template #default="{ row }">
          <span>{{ formatDateTime(row.createdAt) }}</span>
        </template>
      </el-table-column>
      <el-table-column label="操作" width="100" fixed="right">
        <template #default="{ row }">
          <el-dropdown trigger="click" @command="(command: FeedbackStatus) => handleFeedback(row, command)">
            <el-button
              link
              type="primary"
              :loading="updatingId === row.id"
              :disabled="updatingId !== '' && updatingId !== row.id"
            >
              处理
            </el-button>
            <template #dropdown>
              <el-dropdown-menu>
                <el-dropdown-item
                  v-for="option in FEEDBACK_STATUS_OPTIONS"
                  :key="option.value"
                  :command="option.value"
                  :disabled="option.value === row.status"
                >
                  {{ option.label }}{{ option.value === row.status ? '（当前）' : '' }}
                </el-dropdown-item>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
        </template>
      </el-table-column>
      <template #empty>
        <el-empty description="暂无用户反馈" :image-size="80" />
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
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { ElMessage } from 'element-plus';
import ApiStateAlert from '@/components/ApiStateAlert.vue';
import { listFeedback, updateFeedbackStatus, type FeedbackRow, type FeedbackStatus } from '@/api/modules';
import { ApiError } from '@/api/http';
import { usePagedList } from '@/composables/usePagedList';
import {
  feedbackStatusLabel,
  feedbackStatusType,
  feedbackTypeLabel,
  formatDateTime,
} from '@/utils/format';

const { rows, total, page, pageSize, state, message, query, load, search, reset, changePage } =
  usePagedList(listFeedback, { status: '', type: '', userId: '' });

/** 处理状态选项：与后端 FeedbackStatus 枚举一一对应 */
const FEEDBACK_STATUS_OPTIONS: Array<{ value: FeedbackStatus; label: string }> = [
  { value: 'pending', label: '待处理' },
  { value: 'processing', label: '处理中' },
  { value: 'resolved', label: '已解决' },
  { value: 'closed', label: '已关闭' },
];

const updatingId = ref('');

/** 仅提交 status；处理人由后端依据当前登录管理员写入，失败时保留原数据 */
async function handleFeedback(row: FeedbackRow, status: FeedbackStatus): Promise<void> {
  if (updatingId.value || row.status === status) return;
  updatingId.value = row.id;
  try {
    await updateFeedbackStatus(row.id, status);
    ElMessage.success(`已更新为「${feedbackStatusLabel(status)}」`);
    await load();
  } catch (error) {
    ElMessage.error(error instanceof ApiError ? error.message : '操作失败，请稍后重试');
  } finally {
    updatingId.value = '';
  }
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
</style>
