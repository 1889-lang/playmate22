import { createRouter, createWebHashHistory } from 'vue-router';
import { clearSession, getToken, setSession, getAdminName } from '@/stores/auth';
import { fetchMe } from '@/api/modules';

/** 本次页面会话是否已通过服务端校验；刷新页面会重置为 false，从而触发一次 fetchMe */
let sessionVerified = false;

const router = createRouter({
  // 使用 hash 模式：管理后台产物是纯静态文件，Nginx 无需额外 rewrite
  history: createWebHashHistory(),
  routes: [
    {
      path: '/login',
      name: 'login',
      component: () => import('@/views/LoginView.vue'),
      meta: { public: true, title: '管理员登录' },
    },
    {
      path: '/',
      component: () => import('@/layouts/AdminLayout.vue'),
      redirect: '/users',
      children: [
        {
          path: 'users',
          name: 'users',
          component: () => import('@/views/UsersView.vue'),
          meta: { title: '用户管理' },
        },
        {
          path: 'members',
          name: 'members',
          component: () => import('@/views/MembersView.vue'),
          meta: { title: '会员管理' },
        },
        {
          path: 'babies',
          name: 'babies',
          component: () => import('@/views/BabiesView.vue'),
          meta: { title: '宝宝档案' },
        },
        {
          path: 'activities',
          name: 'activities',
          component: () => import('@/views/ActivitiesView.vue'),
          meta: { title: '活动管理' },
        },
        {
          path: 'records',
          name: 'records',
          component: () => import('@/views/RecordsView.vue'),
          meta: { title: '成长记录' },
        },
        {
          path: 'feedback',
          name: 'feedback',
          component: () => import('@/views/FeedbackView.vue'),
          meta: { title: '用户反馈' },
        },
        {
          path: 'invites',
          name: 'invites',
          component: () => import('@/views/InvitesView.vue'),
          meta: { title: '邀请记录' },
        },
        {
          path: 'orders',
          name: 'orders',
          component: () => import('@/views/OrdersView.vue'),
          meta: { title: '会员订单' },
        },
        {
          path: 'redeems',
          name: 'redeems',
          component: () => import('@/views/RedeemsView.vue'),
          meta: { title: '兑换码' },
        },
      ],
    },
    { path: '/:pathMatch(.*)*', redirect: '/users' },
  ],
});

router.beforeEach(async (to) => {
  const token = getToken();

  // 登录页：已登录用户直接进后台；未登录放行
  if (to.meta.public) {
    if (to.name === 'login' && token) return { path: '/users' };
    return true;
  }

  // 受保护页面：无 token 直接跳登录
  if (!token) return { name: 'login' };

  // 有 token：首次进入（含整页刷新）向服务端校验会话有效性
  if (!sessionVerified) {
    try {
      const { admin } = await fetchMe();
      // 以服务端返回为准刷新本地身份信息，避免本地被篡改的角色/昵称长期生效
      setSession(token, admin.displayName || getAdminName(), admin.role);
      sessionVerified = true;
    } catch {
      // 会话失效（含 401）：http.ts 已尝试清理并跳转，这里再兜底一次（幂等）
      clearSession();
      sessionVerified = false;
      return { name: 'login' };
    }
  }

  return true;
});

export default router;
