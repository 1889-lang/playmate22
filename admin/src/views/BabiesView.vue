<template>
  <el-card shadow="never">
    <div class="page-header">
      <h2>宝宝档案</h2>
      <span class="hint">一个用户仅一个宝宝档案（user_id 唯一约束）</span>
    </div>

    <div class="toolbar">
      <el-input
        v-model="query.keyword"
        placeholder="按昵称 / 用户 ID 搜索"
        clearable
        style="width: 240px"
        @keyup.enter="search"
        @clear="search"
      />
      <el-button type="primary" @click="search">查询</el-button>
      <el-button @click="reset">重置</el-button>
      <span class="muted">月龄按已确认的生日计算；生日为空表示用户尚未填写，不做推算</span>
    </div>

    <ApiStateAlert :state="state" :message="message" />

    <el-table v-loading="state === 'loading'" :data="rows" border>
      <el-table-column prop="id" label="档案 ID" min-width="200" show-overflow-tooltip />
      <el-table-column prop="userId" label="所属用户" min-width="200" show-overflow-tooltip />
      <el-table-column label="微信 openid" min-width="200" show-overflow-tooltip>
        <template #default="{ row }">
          <span v-if="row.userOpenId" :title="'关联用户 ' + row.userId">{{ maskOpenId(row.userOpenId) }}</span>
          <span v-else class="muted">—</span>
        </template>
      </el-table-column>
      <el-table-column label="昵称" width="140">
        <template #default="{ row }">
          <span>{{ row.nickname || '—' }}</span>
        </template>
      </el-table-column>
      <el-table-column label="生日" width="160">
        <template #default="{ row }">
          <el-tag v-if="row.birthday" size="small" type="success">{{ formatDate(row.birthday) }}</el-tag>
          <span v-else class="muted">未确认</span>
        </template>
      </el-table-column>
      <el-table-column label="月龄" width="120">
        <template #default="{ row }">
          <span v-if="row.birthday">{{ calcMonths(row.birthday) }} 个月</span>
          <span v-else class="muted">—</span>
        </template>
      </el-table-column>
      <el-table-column prop="createdAt" label="创建时间" width="200" />
      <template #empty>
        <el-empty description="暂无宝宝档案" :image-size="80" />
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
import { onMounted } from 'vue';
import ApiStateAlert from '@/components/ApiStateAlert.vue';
import { listBabies } from '@/api/modules';
import { maskOpenId } from '@/utils/format';
import { usePagedList } from '@/composables/usePagedList';

const { rows, total, page, pageSize, state, message, query, load, search, reset, changePage } =
  usePagedList(listBabies, { keyword: '' });

function formatDate(value: string): string {
  return value.slice(0, 10);
}

/** 由已确认的生日计算月龄；无生日时不做任何推算 */
function calcMonths(birthday: string): number {
  const birth = new Date(birthday);
  const now = new Date();
  let months = (now.getFullYear() - birth.getFullYear()) * 12 + (now.getMonth() - birth.getMonth());
  if (now.getDate() < birth.getDate()) months -= 1;
  return Math.max(months, 0);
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
