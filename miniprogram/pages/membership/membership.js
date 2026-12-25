/**
 * 会员页（兼容入口，路径保留避免旧链接失效）
 *
 * 购买逻辑已统一收敛到 components/vip-modal（inline 模式内嵌本页）：
 *   - 商品与价格：服务端 /api/public/membership/products
 *   - 下单与支付：utils/pay-api（微信虚拟支付，与弹窗组件同一套逻辑）
 *   - 支付成功后由组件刷新会员状态，本页经 purchased 事件同步顶部展示
 *
 * 本页只保留会员状态卡与到期展示，避免与弹窗组件重复维护两套购买代码。
 */
const payApi = require('../../utils/pay-api');
const auth = require('../../utils/auth');

Page({
  data: {
    /** 当前会员状态 */
    hasMembership: false,
    expiresText: '',
    remainingDays: 0,
    statusLoaded: false,
  },

  onLoad() {
    // 仅在已有有效登录态时查询会员状态；游客不触发静默微信登录
    if (auth.getSession().loggedIn) this.loadMembership();
    else this.setData({ statusLoaded: true, hasMembership: false, expiresText: '', remainingDays: 0 });
  },

  onShow() {
    // 从支付流程返回或重新进入时刷新真实状态（同样要求已有登录态）
    if (this.data.statusLoaded && auth.getSession().loggedIn) {
      this.loadMembership();
    }
  },

  onPullDownRefresh() {
    this.loadMembership().then(() => {
      wx.stopPullDownRefresh();
    });
  },

  loadMembership() {
    return payApi.fetchMembershipStatus().then((res) => {
      if (!res.ok) {
        // 未登录/登录不可用：保持"未开通"展示，不伪造会员状态
        this.setData({ statusLoaded: true, hasMembership: false, expiresText: '', remainingDays: 0 });
        return;
      }
      const data = res.data || {};
      this.setData({
        statusLoaded: true,
        hasMembership: data.hasMembership === true,
        remainingDays: data.remainingDays || 0,
        expiresText: data.expiresAt ? formatDate(data.expiresAt) : '',
      });
    });
  },

  /** vip-modal 支付成功且服务端确认到账后回调：同步本页状态卡 */
  onVipPurchased() {
    this.loadMembership();
  },
});

/** 到期时间展示：2026-12-13 → 2026年12月13日 */
function formatDate(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const y = date.getFullYear();
  const m = date.getMonth() + 1;
  const d = date.getDate();
  return y + '年' + m + '月' + d + '日';
}
