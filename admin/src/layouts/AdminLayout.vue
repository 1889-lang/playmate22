<template>
  <el-container class="layout">
    <el-aside width="216px" class="layout__aside">
      <div class="brand">
        <span class="brand__dot" />
        <span class="brand__name">玩伴日历</span>
        <span class="brand__tag">管理后台</span>
      </div>
      <el-menu :default-active="activePath" router class="layout__menu">
        <el-menu-item index="/users">
          <el-icon><User /></el-icon>
          <span>用户管理</span>
        </el-menu-item>
        <el-menu-item index="/members">
          <el-icon><Medal /></el-icon>
          <span>会员管理</span>
        </el-menu-item>
        <el-menu-item index="/babies">
          <el-icon><Avatar /></el-icon>
          <span>宝宝档案</span>
        </el-menu-item>
        <el-menu-item index="/activities">
          <el-icon><Reading /></el-icon>
          <span>活动管理</span>
        </el-menu-item>
        <el-menu-item index="/records">
          <el-icon><Calendar /></el-icon>
          <span>成长记录</span>
        </el-menu-item>
        <el-menu-item index="/feedback">
          <el-icon><ChatDotRound /></el-icon>
          <span>用户反馈</span>
        </el-menu-item>
        <el-menu-item index="/invites">
          <el-icon><Share /></el-icon>
          <span>邀请记录</span>
        </el-menu-item>
        <el-menu-item index="/orders">
          <el-icon><Tickets /></el-icon>
          <span>会员订单</span>
        </el-menu-item>
        <el-menu-item index="/redeems">
          <el-icon><Stamp /></el-icon>
          <span>兑换码</span>
        </el-menu-item>
      </el-menu>
      <div class="layout__footnote">
        <div>数据源：服务器 MySQL</div>
        <div>版本 0.1.0</div>
      </div>
    </el-aside>

    <el-container>
      <el-header class="layout__header">
        <div class="layout__title">{{ currentTitle }}</div>
        <div class="layout__user">
          <span class="muted">{{ adminName || '未登录' }}</span>
          <el-button link type="primary" @click="handleLogout">退出登录</el-button>
        </div>
      </el-header>
      <el-main class="layout__main">
        <router-view />
      </el-main>
    </el-container>
  </el-container>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { Avatar, Calendar, ChatDotRound, Medal, Reading, Share, Stamp, Tickets, User } from '@element-plus/icons-vue';
import { clearSession, getAdminName } from '@/stores/auth';

const route = useRoute();
const router = useRouter();

const activePath = computed(() => route.path);
const currentTitle = computed(() => (route.meta.title as string | undefined) ?? '');
const adminName = computed(() => getAdminName());

function handleLogout(): void {
  clearSession();
  void router.replace({ name: 'login' });
}
</script>

<style scoped>
.layout {
  min-height: 100vh;
}

.layout__aside {
  background: #ffffff;
  border-right: 1px solid #ebeef5;
  display: flex;
  flex-direction: column;
  padding: 16px 12px;
}

.brand {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 8px 16px;
}

.brand__dot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: #62ad78;
}

.brand__name {
  font-weight: 600;
  font-size: 15px;
}

.brand__tag {
  font-size: 11px;
  color: #909399;
}

.layout__menu {
  border-right: none;
  flex: 1;
}

.layout__footnote {
  padding: 12px 8px;
  font-size: 11px;
  color: #b1b3b8;
  line-height: 1.8;
}

.layout__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  background: #ffffff;
  border-bottom: 1px solid #ebeef5;
}

.layout__title {
  font-weight: 600;
}

.layout__user {
  display: flex;
  align-items: center;
  gap: 12px;
}

.layout__main {
  padding: 20px;
}
</style>
