import { createRouter, createWebHashHistory } from 'vue-router';
import { getToken } from '@/stores/auth';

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

router.beforeEach((to) => {
  const token = getToken();
  if (!to.meta.public && !token) return { name: 'login' };
  if (to.name === 'login' && token) return { path: '/users' };
  return true;
});

export default router;
