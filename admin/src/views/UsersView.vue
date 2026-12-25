<template>
  <el-card shadow="never">
    <div class="page-header">
      <h2>用户管理</h2>
      <span class="hint">数据来源：服务器 MySQL · users 表</span>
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
      <el-select
        v-model="query.status"
        placeholder="用户状态"
        clearable
        style="width: 160px"
        @change="search"
      >
        <el-option label="正常" value="active" />
        <el-option label="已禁用" value="disabled" />
      </el-select>
      <el-button type="primary" @click="search">查询</el-button>
      <el-button @click="reset">重置</el-button>
    </div>

    <ApiStateAlert :state="state" :message="message" />

    <el-table v-loading="state === 'loading'" :data="rows" border>
      <el-table-column prop="id" label="用户 ID" min-width="220" show-overflow-tooltip />
      <el-table-column prop="openId" label="微信 openid" min-width="200" show-overflow-tooltip>
        <template #default="{ row }">
          <span :title="'用户 ' + row.id">{{ maskOpenId(row.openId) }}</span>
        </template>
      </el-table-column>
      <el-table-column label="状态" width="110">
        <template #default="{ row }">
          <el-tag :type="row.status === 'active' ? 'success' : 'info'" size="small">
            {{ row.status === 'active' ? '正常' : '已禁用' }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column prop="createdAt" label="注册时间" width="200" />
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
</template>

<script setup lang="ts">
import { onMounted } from 'vue';
import ApiStateAlert from '@/components/ApiStateAlert.vue';
import { listUsers } from '@/api/modules';
import { maskOpenId } from '@/utils/format';
import { usePagedList } from '@/composables/usePagedList';

const { rows, total, page, pageSize, state, message, query, load, search, reset, changePage } =
  usePagedList(listUsers, { keyword: '', status: '' });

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
