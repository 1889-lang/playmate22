/**
 * 会员购买页（第一期仅会员订阅，不含主题道具）
 *
 * 数据来源：
 *   - 商品与价格：服务端 /api/public/membership/products（前端不硬编码价格）
 *   - 会员状态：/api/public/membership/status
 *   - 下单与支付：utils/pay-api（微信虚拟支付，signData 原样透传）
 *
 * 规则：
 *   - 已是会员仍可购买，服务端在原到期时间上顺延，前端不做任何本地叠加计算
 *   - 支付取消/失败不改变任何展示状态，只给出提示
 *   - 支付成功后重新拉取会员状态（以服务端为准）
 */
const payApi = require('../../utils/pay-api');

Page({
  data: {
    loading: true,
    paying: false,
    /** 正在支付的商品（用于按钮文案，避免并发点击） */
    payingId: '',
    products: [],
    benefits: [],
    paymentReady: true,
    loadError: '',
    /** 当前会员状态 */
    hasMembership: false,
    expiresText: '',
    remainingDays: 0,
    statusLoaded: false,
    /** 选中商品（点击卡片即选中，同时可直接购买） */
    selectedId: '',
    /** 内部体验商品（仅测试白名单账号由服务端下发，普通用户恒为 null） */
    isTestBuyer: false,
    testProduct: null,
    /** 支付结果提示 */
    hint: '',
    hintType: '',
  },

  onLoad() {
    this.loadAll();
  },

  onShow() {
    // 从支付流程返回或重新进入时刷新真实状态
    if (this.data.statusLoaded) {
      this.loadMembership();
    }
  },

  onPullDownRefresh() {
    this.loadAll(true).then(() => {
      wx.stopPullDownRefresh();
    });
  },

  loadAll(fromPull) {
    return Promise.all([this.loadProducts(), this.loadMembership()]).then(() => {
      if (!fromPull) {
        this.setData({ loading: false });
      }
    });
  },

  loadProducts() {
    return payApi.fetchProducts().then((res) => {
      if (!res.ok) {
        this.setData({
          loadError: (res.error && res.error.message) || '商品加载失败',
          paymentReady: false,
        });
        return;
      }
      const body = res.data || {};
      const products = (body.products || []).map((item) => ({
        productId: item.productId,
        name: item.name,
        priceText: item.priceText,
        priceFen: item.priceFen,
        days: item.days,
        daysText: '有效期 ' + item.days + ' 天',
        // 年卡标记为推荐（仅视觉提示，不影响价格与权益）
        recommended: item.productId === 'vip_year',
      }));
      this.setData({
        products: products,
        benefits: body.benefits || [],
        paymentReady: body.paymentReady !== false,
        loadError: '',
        selectedId: this.data.selectedId || (products[0] ? products[0].productId : ''),
      });
    });
  },

  loadMembership() {
    return payApi.fetchMembershipStatus().then((res) => {
      if (!res.ok) {
        // 未登录/登录不可用：保持"未开通"展示，不伪造会员状态，也不展示测试入口
        this.setData({ statusLoaded: true, isTestBuyer: false, testProduct: null });
        return;
      }
      const data = res.data || {};
      const testProduct = data.isTestBuyer && data.testProduct
        ? {
            productId: data.testProduct.productId,
            name: data.testProduct.name,
            priceText: data.testProduct.priceText,
            days: data.testProduct.days,
            daysText: '有效期 ' + data.testProduct.days + ' 天',
          }
        : null;
      this.setData({
        statusLoaded: true,
        hasMembership: data.hasMembership === true,
        remainingDays: data.remainingDays || 0,
        expiresText: data.expiresAt ? formatDate(data.expiresAt) : '',
        isTestBuyer: !!testProduct,
        testProduct: testProduct,
      });
    });
  },

  selectProduct(e) {
    const productId = e.currentTarget.dataset.id;
    if (!productId) return;
    this.setData({ selectedId: productId, hint: '', hintType: '' });
  },

  onBuyTap(e) {
    const productId = (e.currentTarget.dataset.id || this.data.selectedId || '').trim();
    if (!productId) return;
    if (this.data.paying) return;

    if (!this.data.paymentReady) {
      this.setData({ hint: '支付功能尚未开通，请稍后再试', hintType: 'warn' });
      return;
    }
    if (!payApi.isPaySupported()) {
      this.setData({ hint: '当前微信版本过低，请升级微信后再试', hintType: 'warn' });
      return;
    }

    this.setData({ paying: true, payingId: productId, hint: '', hintType: '' });

    payApi
      .purchase(productId)
      .then((res) => {
        this.setData({ paying: false, payingId: '' });
        if (!res || !res.ok) {
          if (res && res.cancelled) {
            this.setData({ hint: '已取消支付，会员权益未变更', hintType: 'info' });
            return;
          }
          this.setData({
            hint: (res && res.error && res.error.message) || '支付失败，请稍后重试',
            hintType: 'error',
          });
          return;
        }
        // 以服务端返回的最新状态为准
        this.loadMembership();
        if (res.data && res.data.granted) {
          this.setData({ hint: '会员已开通，有效期已更新', hintType: 'success' });
        } else {
          this.setData({ hint: '支付结果确认中，会员将在稍后自动到账', hintType: 'info' });
        }
      })
      .catch(() => {
        this.setData({ paying: false, payingId: '', hint: '支付流程异常，请稍后重试', hintType: 'error' });
      });
  },

  onRetry() {
    this.setData({ loading: true, loadError: '' });
    this.loadAll();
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
