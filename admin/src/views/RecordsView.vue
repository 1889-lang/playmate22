<template>
  <el-card shadow="never">
    <div class="page-header">
      <h2>成长记录</h2>
      <span class="hint">记录来自活动打卡；活动 ID 允许为空，无法唯一确认的历史活动不强绑</span>
    </div>

    <div class="toolbar">
      <el-input
        v-model="query.userId"
        placeholder="按用户 ID 精确查询"
        clearable
        style="width: 220px"
        @keyup.enter="search"
        @clear="search"
      />
      <el-input
        v-model="query.activityId"
        placeholder="按活动 ID 精确查询"
        clearable
        style="width: 180px"
        @keyup.enter="search"
        @clear="search"
      />
      <el-date-picker
        v-model="range"
        type="datetimerange"
        range-separator="至"
        start-placeholder="开始时间"
        end-placeholder="结束时间"
        style="width: 380px"
        @change="search"
      />
      <el-button type="primary" @click="search">查询</el-button>
      <el-button @click="handleReset">重置</el-button>
    </div>

    <ApiStateAlert :state="state" :message="message" />

    <el-table v-loading="state === 'loading'" :data="rows" border>
      <el-table-column prop="userId" label="用户" min-width="180" show-overflow-tooltip />
      <el-table-column prop="activityTitle" label="活动标题（原始）" min-width="200" show-overflow-tooltip />
      <el-table-column label="活动 ID" width="110">
        <template #default="{ row }">
          <span v-if="row.activityId">{{ row.activityId }}</span>
          <span v-else class="muted">未关联</span>
        </template>
      </el-table-column>
      <el-table-column label="时长(分钟)" width="110">
        <template #default="{ row }">
          <span>{{ row.durationMinutes ?? '—' }}</span>
        </template>
      </el-table-column>
      <el-table-column label="打卡次数" width="110">
        <template #default="{ row }">
          <span>{{ row.totalCount ?? '—' }}</span>
        </template>
      </el-table-column>
      <el-table-column label="心情" width="130">
        <template #default="{ row }">
          <span>{{ row.mood || '—' }}</span>
        </template>
      </el-table-column>
      <el-table-column label="完成时间" width="200">
        <template #default="{ row }">
          <span>{{ formatDateTime(row.playedAt) }}</span>
        </template>
      </el-table-column>
      <template #empty>
        <el-empty description="暂无成长记录" :image-size="80" />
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
import ApiStateAlert from '@/components/ApiStateAlert.vue';
import { listRecords, type ListParams } from '@/api/modules';
import { usePagedList } from '@/composables/usePagedList';
import { formatDateTime } from '@/utils/format';

/** 日期区间在本地保存为 Date[]，请求前转换为 ISO 字符串（后端格式为 date-time） */
const range = ref<[Date, Date] | null>(null);

function recordFetcher(params: ListParams) {
  return listRecords({
    ...params,
    dateFrom: range.value ? range.value[0].toISOString() : undefined,
    dateTo: range.value ? range.value[1].toISOString() : undefined,
  });
}

const { rows, total, page, pageSize, state, message, query, load, search, reset, changePage } =
  usePagedList(recordFetcher, { userId: '', activityId: '' });

function handleReset(): void {
  range.value = null;
  reset();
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
