<template>
  <el-alert
    v-if="state !== 'ok'"
    :type="state === 'loading' ? 'info' : 'warning'"
    :closable="false"
    show-icon
    class="api-alert"
  >
    <template #title>
      <span v-if="state === 'loading'">正在请求接口…</span>
      <span v-else-if="state === 'unavailable'">接口尚未接入</span>
      <span v-else>接口请求失败</span>
    </template>
    <div class="api-alert__desc">
      {{ message }}
    </div>
  </el-alert>
</template>

<script setup lang="ts">
import type { ApiState } from '@/composables/usePagedList';

defineProps<{
  state: ApiState;
  message: string;
}>();
</script>

<style scoped>
.api-alert {
  margin-bottom: 16px;
}

.api-alert__desc {
  margin-top: 4px;
  font-size: 12px;
  line-height: 1.6;
}
</style>
