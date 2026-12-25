/**
 * 统一会员购买弹窗（底部半屏 sheet）
 *
 * 数据来源与规则（与独立会员页一致，购买逻辑复用 utils/pay-api）：
 *   - 商品与价格：服务端 /api/public/membership/products（前端不硬编码价格，
 *     仅在接口异常时用静态配置兜底展示 UI，下单仍由服务端定价与销售开关把关）
 *   - 下单与支付：utils/pay-api.purchase（微信虚拟支付，signData 原样透传）
 *   - 支付成功后重新拉取会员状态（以服务端为准），确认到账才提示开通成功并关闭
 *
 * 两种形态：
 *   - 弹窗模式（默认）：底部半屏弹层，bind:close / bind:purchased 通知页面
 *   - inline 模式（inline="{{true}}"）：同一份内容内嵌在页面流中使用（独立会员页复用）
 */
const payApi = require('../../utils/pay-api');
const auth = require('../../utils/auth');

/** 商品接口异常时的静态兜底展示（仅 UI；下单仍走服务端校验） */
const FALLBACK_PRODUCTS = [
  { productId: 'vip_week', name: '会员周卡', priceText: '9.9', priceFen: 990, days: 7, tag: '', perDay: '' },
  { productId: 'vip_month', name: '会员月卡', priceText: '25.9', priceFen: 2590, days: 30, tag: '', perDay: '' },
  { productId: 'vip_year', name: '会员年卡', priceText: '128', priceFen: 12800, days: 365, tag: '超值省心', perDay: '约¥0.35/天' },
];

/** 默认选中的商品（月卡） */
const DEFAULT_SELECTED = 'vip_month';

/** 会员权益（仅保留三项，"已上架主题"为过期文案已删除） */
const VIP_BENEFITS = [
  '会员期间解锁全部会员活动',
  '后续新增会员活动自动解锁',
  '购买后有效期自动顺延',
];

/** 支付成功后的自动关闭延迟（留出成功提示的阅读时间） */
const AUTO_CLOSE_DELAY_MS = 1200;

/** 周/月/年排序权重（兜底数据与服务端顺序保持一致） */
const TIER_ORDER = { vip_week: 0, vip_month: 1, vip_year: 2, vip_test_1d: 9 };

/** 已确认 SKU 的有效期天数（仅当服务端未返回有效 days 时兜底，绝不覆盖接口数据） */
const SKU_DAYS = { vip_week: 7, vip_month: 30, vip_year: 365 };

Component({
  properties: {
    visible: { type: Boolean, value: false },
    /** inline=true 时作为页面内嵌块渲染（独立会员页复用同一份购买逻辑） */
    inline: { type: Boolean, value: false },
  },

  data: {
    loading: true,
    paying: false,
    /** 正在支付的商品（用于按钮文案，避免并发点击） */
    payingId: '',
    products: [],
    benefits: VIP_BENEFITS,
    paymentReady: true,
    loadError: '',
    fromFallback: false,
    /** 当前会员状态（弹窗内轻展示，以服务端 /membership/status 为唯一事实来源） */
    hasMembership: false,
    remainingDays: 0,
    /** 会员状态是否已完成首次确认（未确认前不得显示「立即开通/立即续费」） */
    membershipLoaded: false,
    /** 主按钮文案（按服务端会员状态区分开通/续费） */
    buyActionText: '',
    /** 底部合规说明（按会员状态区分，不重复「顺延」文案） */
    bottomNote: '',
    /** 选中商品 */
    selectedId: '',
    /** 选中商品价格文案（主按钮「立即开通 · ¥xx」用） */
    selectedPriceText: '',
    /** 选中商品有效期文案（如「7 天」） */
    selectedDaysText: '',
    /** 内部体验商品（仅测试白名单账号由服务端下发，普通用户恒为 null） */
    isTestBuyer: false,
    testProduct: null,
    /** 支付结果提示 */
    hint: '',
    hintType: '',
    /** 是否已阅读并同意《用户服务协议》与《隐私政策》（默认未勾选，不得默认勾选） */
    agreed: false,
  },

  lifetimes: {
    attached() {
      this.loadProducts();
    },
    detached() {
      this._clearAutoClose();
    },
  },

  observers: {
    visible(open) {
      if (open && !this.data.products.length) {
        this.loadProducts();
      }
    },
  },

  methods: {
    preventProp() {},

    /* ---------------- 数据加载 ---------------- */

    /** 对外暴露：页面下拉刷新等场景可调 selectComponent('#vip').reload() */
    reload() {
      this._clearAutoClose();
      this.setData({ loading: true, loadError: '', hint: '', hintType: '' });
      this.loadProducts();
      this.loadMembership();
    },

    loadProducts() {
      return payApi.fetchProducts().then((res) => {
        if (!res.ok) {
          // 接口异常：静态兜底展示 UI（下单仍由服务端定价与销售开关把关）
          const fallbackSelected = this.data.selectedId || DEFAULT_SELECTED;
          this.setData({
            loading: false,
            products: FALLBACK_PRODUCTS,
            fromFallback: true,
            loadError: (res.error && res.error.message) || '商品加载失败，以下为参考价格',
            paymentReady: false,
            selectedId: fallbackSelected,
          });
          this.refreshActionState();
          this.loadMembership();
          return;
        }
        const body = res.data || {};
        let products = (body.products || []).map((item) => {
          // 有效期天数：优先服务端 days；无效/缺失时按已确认 SKU 兜底（不覆盖有效数据）
          const serverDays = Number(item.days);
          const days = Number.isFinite(serverDays) && serverDays > 0 ? serverDays : (SKU_DAYS[item.productId] || 0);
          return {
            productId: item.productId,
            name: item.name,
            priceText: item.priceText,
            priceFen: item.priceFen,
            days: days,
            daysText: days + ' 天',
            tag: item.productId === 'vip_year' ? '超值省心' : '',
            perDay: item.productId === 'vip_year' ? '约¥0.35/天' : '',
          };
        });
        // 服务端顺序已按周月年，这里再做一次稳定排序兜底
        products = products.slice().sort((a, b) => (TIER_ORDER[a.productId] ?? 5) - (TIER_ORDER[b.productId] ?? 5));
        const selectable = products.length ? products : FALLBACK_PRODUCTS;
        const selectedId = this.pickDefaultSelected(selectable);
        this.setData({
          loading: false,
          products: selectable,
          fromFallback: false,
          loadError: '',
          paymentReady: body.paymentReady !== false,
          selectedId: selectedId,
        });
        this.refreshActionState();
        this.loadMembership();
      });
    },

    /** 默认选中月卡；服务端未下发月卡时退回第一档 */
    pickDefaultSelected(products) {
      if (products.some((item) => item.productId === DEFAULT_SELECTED)) return DEFAULT_SELECTED;
      return products[0] ? products[0].productId : '';
    },

    loadMembership() {
      return payApi.fetchMembershipStatus().then((res) => {
        if (!res.ok) {
          // 未登录/登录不可用：按"未开通"处理（此时显示「立即开通」是正确状态）
          this.setData({ isTestBuyer: false, testProduct: null, hasMembership: false, remainingDays: 0, membershipLoaded: true });
          this.refreshActionState();
          return;
        }
        const data = res.data || {};
        const testProduct = data.isTestBuyer && data.testProduct
          ? {
              productId: data.testProduct.productId,
              name: data.testProduct.name,
              priceText: data.testProduct.priceText,
              days: data.testProduct.days,
              daysText: data.testProduct.days + ' 天 · 现网真实支付',
            }
          : null;
        this.setData({
          hasMembership: data.hasMembership === true,
          remainingDays: data.remainingDays || 0,
          membershipLoaded: true,
          isTestBuyer: !!testProduct,
          testProduct: testProduct,
        });
        this.refreshActionState();
      });
    },

    /* ---------------- 协议同意 ---------------- */

    /** 勾选/取消协议（用户显式操作，绝不做默认勾选） */
    toggleAgree() {
      this.setData({ agreed: !this.data.agreed });
    },

    /** 打开协议全文：dataset.type = service | privacy */
    openAgreement(e) {
      const type = (e && e.currentTarget && e.currentTarget.dataset.type) === 'privacy' ? 'privacy' : 'service';
      wx.navigateTo({ url: '/pages/agreement/agreement?type=' + type });
    },

    /* ---------------- 交互 ---------------- */

    selectProduct(e) {
      const productId = e.currentTarget.dataset.id;
      if (!productId) return;
      this.setData({ selectedId: productId, hint: '', hintType: '' });
      this.refreshActionState();
    },

    /** 按 ID 在给定商品数组（或当前 data）中取价格文案 */
    priceTextOf(productId, list) {
      const products = Array.isArray(list) && list.length ? list : this.data.products;
      const product = products.find((item) => item.productId === productId);
      return product ? product.priceText : '';
    },

    /**
     * 刷新主按钮与底部说明（会员状态以服务端为准）：
     *   - 会员状态未确认前不显示「立即开通/立即续费」，避免状态未定就误导用户
     *   - 当前会员且剩余天数 > 0 → 「立即续费」（购买后有效期自动顺延规则不变）
     *   - 其余（含未登录）→ 「立即开通」
     */
    refreshActionState() {
      const product = this.getSelectedProduct();
      const price = product ? product.priceText : '';
      const days = product && product.days > 0 ? product.days + ' 天' : '';
      const patch = { selectedPriceText: price, selectedDaysText: days, buyActionText: '', bottomNote: '' };
      if (this.data.membershipLoaded) {
        const isMember = this.data.hasMembership === true && (this.data.remainingDays || 0) > 0;
        patch.buyActionText = isMember
          ? '立即续费 · ¥' + price
          : '立即开通 · ¥' + price;
        patch.bottomNote = isMember
          ? '当前会员剩余 ' + this.data.remainingDays + ' 天 · 虚拟支付不支持自动续费'
          : '虚拟支付不支持自动续费 · 到期后足迹永久保留';
      }
      this.setData(patch);
    },

    handleClose() {
      if (this.data.paying) return;
      this.triggerEvent('close');
    },

    getSelectedProduct() {
      return this.data.products.find((item) => item.productId === this.data.selectedId) || null;
    },

    /* ---------------- 购买（复用 utils/pay-api，与独立会员页同一套逻辑） ---------------- */

    onBuyTap() {
      const product = this.getSelectedProduct();
      if (!product) return;
      this._purchase(product.productId);
    },

    /** 内部体验商品购买（仅白名单账号可见该入口） */
    onTestBuyTap() {
      if (!this.data.testProduct) return;
      this._purchase(this.data.testProduct.productId);
    },

    _purchase(productId) {
      if (!productId) return;
      if (this.data.paying) return; // 防连点

      // 购买前必须先阅读并同意协议；未同意不得触发微信登录与下单支付。
      // 公开内容浏览不受此限制（本弹窗仅在用户主动购买时出现）。
      if (!this.data.agreed) {
        this.setData({
          hint: '请先阅读并同意《用户服务协议》与《隐私政策》',
          hintType: 'warn',
        });
        return;
      }

      // 购买必须登录：登录检查排在支付能力检查之前，确保未登录用户点购买时
      // 一定先看到明确登录提示，而不是先撞上「支付功能尚未开通」等兜底文案。
      // 登录仅用于创建订单与发放权益，不会自动开启云端保存，也不影响游客本地活动。
      const session = auth.getSession();
      if (!session || !session.loggedIn) {
        wx.showModal({
          title: '购买会员需先登录',
          content: '请先登录微信账号，登录仅用于创建订单与发放会员权益，不会自动开启宝宝档案或成长足迹云端保存。',
          confirmText: '去登录',
          cancelText: '暂不购买',
          success: (modalRes) => {
            if (!modalRes || !modalRes.confirm) {
              this.setData({ hint: '已取消购买，会员权益未变更', hintType: 'info' });
              return;
            }
            auth.ensureLogin().then((loginRes) => {
              if (!loginRes || !loginRes.ok) {
                this.setData({
                  hint: (loginRes && loginRes.error && loginRes.error.message) || '登录失败，请稍后重试',
                  hintType: 'error',
                });
                return;
              }
              // 登录成功后重新走完整检查链（此时已登录，会继续校验支付开关），
              // 绝不直接下单，避免绕过 paymentReady 兜底。
              this._purchase(productId);
            });
          },
          fail: () => {
            this.setData({ hint: '暂时无法弹出登录提示，请稍后重试', hintType: 'error' });
          },
        });
        return;
      }

      if (!this.data.paymentReady) {
        this.setData({ hint: '支付功能尚未开通，请稍后再试', hintType: 'warn' });
        return;
      }
      if (!payApi.isPaySupported()) {
        this.setData({ hint: '当前微信版本过低，请升级微信后再试', hintType: 'warn' });
        return;
      }

      this._doPurchase(productId);
    },

    /** 已登录（或用户确认登录后）的真实支付链路；商品、价格与支付流程完全不变 */
    _doPurchase(productId) {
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
            // 已支付但服务端尚未确认到账：提示确认中（info），不得提前显示开通成功
            const pending = res && res.error && res.error.type === 'pending';
            this.setData({
              hint: (res && res.error && res.error.message) || '支付失败，请稍后重试',
              hintType: pending ? 'info' : 'error',
            });
            return;
          }
          // 支付成功：以服务端确认结果为准，先刷新状态再提示/关闭
          this.loadMembership().then(() => {
            if (res.data && res.data.granted) {
              this.setData({ hint: '会员已开通，有效期已更新', hintType: 'success' });
              this.triggerEvent('purchased', {
                productId: productId,
                membership: (res.data && res.data.membership) || null,
              });
              this._autoClose();
            } else {
              // 已支付但服务端尚未确认到账：不得提前显示开通成功
              this.setData({ hint: '支付结果确认中，会员将在稍后自动到账', hintType: 'info' });
            }
          });
        })
        .catch(() => {
          this.setData({ paying: false, payingId: '', hint: '支付流程异常，请稍后重试', hintType: 'error' });
        });
    },

    /* ---------------- 内部 ---------------- */

    _autoClose() {
      this._clearAutoClose();
      if (this.data.inline) return; // 内嵌模式不自动关闭
      this._autoCloseTimer = setTimeout(() => {
        this._autoCloseTimer = null;
        this.triggerEvent('close');
      }, AUTO_CLOSE_DELAY_MS);
    },

    _clearAutoClose() {
      if (this._autoCloseTimer) {
        clearTimeout(this._autoCloseTimer);
        this._autoCloseTimer = null;
      }
    },
  },
});
