<template>
  <div class="login">
    <el-card class="login__card" shadow="never">
      <div class="login__brand">
        <span class="login__dot" />
        <h1>玩伴日历 · 管理后台</h1>
      </div>
      <p class="muted login__desc">
        管理员账号存放在服务器数据库（admins 表），由服务端初始化脚本创建，前端不保存任何账号密码。
      </p>

      <el-form :model="form" label-position="top" @submit.prevent="handleSubmit">
        <el-form-item label="账号">
          <el-input v-model="form.username" autocomplete="username" placeholder="请输入管理员账号" />
        </el-form-item>
        <el-form-item label="密码">
          <el-input
            v-model="form.password"
            type="password"
            show-password
            autocomplete="current-password"
            placeholder="请输入密码"
          />
        </el-form-item>

        <el-alert v-if="errorMessage" :title="errorMessage" type="error" :closable="false" show-icon />

        <el-button
          class="login__submit"
          type="primary"
          native-type="submit"
          :loading="submitting"
          @click="handleSubmit"
        >
          登录
        </el-button>
      </el-form>

      <div class="login__hint muted">
        若提示「数据库未配置或暂不可用」，说明服务器数据库尚未搭建完成。
      </div>
    </el-card>
  </div>
</template>

<script setup lang="ts">
import { reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import { ApiError, isNotConnected } from '@/api/http';
import { login } from '@/api/modules';
import { setSession } from '@/stores/auth';

const router = useRouter();
const form = reactive({ username: '', password: '' });
const submitting = ref(false);
const errorMessage = ref('');

async function handleSubmit(): Promise<void> {
  if (submitting.value) return;
  errorMessage.value = '';

  if (!form.username.trim() || form.password.length < 8) {
    errorMessage.value = '请输入账号，密码至少 8 位';
    return;
  }

  submitting.value = true;
  try {
    const result = await login(form.username.trim(), form.password);
    setSession(result.token, result.admin.displayName || result.admin.username, result.admin.role);
    await router.replace({ path: '/users' });
  } catch (error) {
    if (error instanceof ApiError) {
      errorMessage.value = isNotConnected(error)
        ? `登录接口暂不可用：${error.message}`
        : error.message;
    } else {
      errorMessage.value = '登录失败，请稍后重试';
    }
  } finally {
    submitting.value = false;
  }
}
</script>

<style scoped>
.login {
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  background: #f7f7f4;
}

.login__card {
  width: 380px;
  border-radius: 12px;
}

.login__brand {
  display: flex;
  align-items: center;
  gap: 8px;
}

.login__dot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: #62ad78;
}

.login__brand h1 {
  font-size: 17px;
  margin: 0;
}

.login__desc {
  margin: 10px 0 18px;
  line-height: 1.7;
}

.login__submit {
  width: 100%;
  margin-top: 16px;
}

.login__hint {
  margin-top: 14px;
  line-height: 1.7;
}
</style>
