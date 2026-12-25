const babyApi = require('../../utils/baby-api');
const feedbackApi = require('../../utils/feedback-api');
const inviteApi = require('../../utils/invite-api');
// 邀请链路协调器（登录成功后自动绑定）。测试环境可能未 mock 本模块，做可选降级：
// 有则委托（与 auth 登录事件共用同一防重锁），无则沿用本页 tryBindStoredInvite 兜底逻辑。
let inviteFlow = null;
try {
  inviteFlow = require('../../utils/invite-flow');
} catch (e) {
  inviteFlow = null;
}
const payApi = require('../../utils/pay-api');
const redeemApi = require('../../utils/redeem-api');
const vipModalPage = require('../../utils/vip-modal-page');
// 邀请新用户首次登录后的宝宝档案引导状态（纯本地持久化，按账号分区）
let inviteOnboarding = null;
try {
  inviteOnboarding = require('../../utils/invite-onboarding');
} catch (e) {
  inviteOnboarding = null;
}
const profileStore = require('../../utils/profile-store');
const memberStore = require('../../utils/member-store');
const inviteStore = require('../../utils/invite-store');
const accountScope = require('../../utils/account-scope');
const auth = require('../../utils/auth');
const cloudConsent = require('../../utils/cloud-consent');

const NAME_SYNC_DELAY = 700;
/** 儿童个人信息监护人同意标记（按账号分区存储） */
const GUARDIAN_CONSENT_KEY = 'child_guardian_consent_by_scope';

/** 会员中心入口文案（三种状态） */
const MEMBER_ENTRY_TEXT = {
  active: '查看会员详情 · 续费权益',
  expired: '续费会员 · 解锁会员专享活动',
  free: '开通会员 · 解锁会员专享活动'
};

/**
 * 入口状态判定（纯函数，便于单测）：
 *   active  —— 服务端 hasMembership=true（剩余 1 天也属于有效，走续费）
 *   expired —— 服务端已失效，但本地留有服务端下发过的到期时间且已过去（曾开通）
 *   free    —— 从未开通
 */
function resolveMemberEntryState(input) {
  const src = input || {};
  if (src.active === true) return 'active';
  const stored = src.storedExpiry ? Date.parse(src.storedExpiry) : NaN;
  if (!Number.isNaN(stored) && stored <= (src.now || Date.now())) return 'expired';
  return 'free';
}

/**
 * 服务端到期时间 → 本地日历日期 YYYY-MM-DD。
 * 只做展示格式化，绝不参与「当前是否会员」判断（那只认服务端 hasMembership）。
 */
function formatExpiryDate(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return y + '-' + m + '-' + d;
}

/**
 * 会员卡片有效期文案。
 * 有效性沿用服务端 hasMembership，不在本地按到期时间自行判断。
 * 剩余天数直接取服务端 remainingDays（后端 Math.ceil(剩余毫秒/86400000)），
 * 因此当天到期服务端仍判有效并返回 1 天，与后端口径完全一致。
 */
function buildMemberValidityText(input) {
  const src = input || {};
  if (src.hasMembership !== true) return '';
  const date = formatExpiryDate(src.expiresAt);
  if (!date) return '';
  const days = Number.isFinite(src.remainingDays) ? src.remainingDays : 0;
  return '有效期至 ' + date + '（剩余 ' + days + ' 天）';
}

function readMemberExpiry() {
  // 只读当前账号分区；旧版全局 pm_member_expiry_at 无归属，绝不读取
  return memberStore.readExpiry();
}

function writeMemberExpiry(value) {
  // 只写当前账号分区，换账号后自然回到 free
  memberStore.writeExpiry(value);
}

Page({
  data: {
    babyName: '',
    babyAge: null,
    monthGroup0: [0, 1, 2, 3, 4, 5, 6],
    monthGroup1: [7, 8, 9, 10, 11, 12],
    monthGroup2: [13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24],
    monthGroup3: [25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36],
    /** 当前账号分区是否已有真实档案（不再用「值是否等于默认名」猜测） */
    hasLocalProfile: false,
    showAgeModal: false,
    // 服务器档案同步状态：idle(游客/未同步) | syncing | ok | error
    sortSyncState: 'idle',
    syncHint: '',
    // 邀请好友卡片：仅保留邀请码（分享路径依赖），统计与记录列表不在小程序端展示
    inviteCode: '',
    showInviteRules: false,
    showRightsModal: false,
    // 会员状态（只读服务端结果，不在本地推算到期时间）
    memberStatusText: '免费体验版',
    /** 入口文案：active / expired / free，与服务端状态同源同步 */
    memberEntryText: MEMBER_ENTRY_TEXT.free,
    isVipModalOpen: false,
    memberState: 'free',
    hasMembership: false,
    /** 会员卡片有效期展示：仅有效会员非空，内容来自服务端权威字段 */
    memberValidityText: '',
    /** 当前是否为登录态：仅用于控制「退出登录」入口显示，不用于身份判定 */
    loggedIn: false,
    /** 是否已授权完整足迹云端保存：仅用于授权开关展示 */
    cloudSaveEnabled: false,
    /** 邀请新用户首次登录后的轻量宝宝档案引导：仅一次性展示 */
    showBabyGuide: false
  },

  onLoad(options) {
    // 分享链接携带的邀请码：先落本地暂存，登录成功后向服务端绑定
    this.stageInviteCode(options && options.inviteCode);
    // 邀请绑定成功（服务端已发奖）后，由协调器广播到此页；仅记录订阅，不发请求。
    if (inviteFlow && typeof inviteFlow.onInviteBound === 'function') {
      this._unsubInviteBound = inviteFlow.onInviteBound(() => this.maybeShowBabyGuide());
    }
  },

  onShow() {
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      this.getTabBar().setData({ selected: 3 });
    }
    // 兜底恢复 TabBar（onHide 已复位弹窗，此处防任何异常导致的常驻隐藏）
    vipModalPage.showTabBar(this);
    this.loadLocalProfile();
    // 热启动（TabBar 页不会重入 onLoad）时只能从"本次进入参数"取邀请码
    this.collectEnterInviteCode();
    // 本期规则：未登录用户正常浏览档案页本地内容，禁止为"同步档案/查会员/查邀请"静默登录。
    // 只有本地已有有效登录态时才进行服务端同步；游客保留本地档案与本地展示状态。
    const session = auth.getSession();
    const loggedIn = !!(session && session.loggedIn);
    // 仅用于 UI 展示，不参与任何身份/归属判定
    this.setData({
      loggedIn: loggedIn,
      cloudSaveEnabled: loggedIn ? cloudConsent.isCloudSaveEnabled() : false
    });
    if (loggedIn) {
      this.syncBabyFromServer();
      this.tryBindStoredInvite();
      this.refreshInvite();
      this.refreshMembership();
    } else {
      this.setData({ memberState: 'free', hasMembership: false, memberValidityText: '' });
    }
    // 一次性引导：覆盖「pending 在页面未激活期间被标记」及冷启动恢复场景
    this.maybeShowBabyGuide();
  },

  onUnload() {
    if (this._nameTimer) clearTimeout(this._nameTimer);
    if (typeof this._unsubInviteBound === 'function') {
      this._unsubInviteBound();
      this._unsubInviteBound = null;
    }
    // 卸载兜底：避免 TabBar 停留在隐藏态（Tab 页实例常驻，卸载少见但必须防御）
    vipModalPage.showTabBar(this);
  },

  /**
   * Tab 页 onHide：switchTab 离开时 Tab 页实例常驻、不触发 onLoad，
   * 必须在此强制复位弹窗状态，否则切回时弹窗残留（根因修复）。
   */
  onHide() {
    vipModalPage.forceCloseOnPageHide(this);
  },

  /** 微信原生分享：路径携带专属邀请码（游客也可分享，绑定在登录后完成） */
  onShareAppMessage() {
    const code = this.data.inviteCode;
    return {
      title: '不知道在家陪娃玩什么？送你 3 天玩伴会员，一起解锁适龄玩法',
      path: '/pages/profile/profile' + (code ? '?inviteCode=' + code : '')
    };
  },

  /* ---------- 邀请好友 ---------- */

  refreshInvite() {
    const seq = (this._inviteSeq || 0) + 1;
    this._inviteSeq = seq;

    // 仅获取邀请码用于分享路径；统计与记录列表已在小程序端移除，
    // 服务端 / 管理后台统计与明细接口完全不动。
    inviteApi.fetchInviteInfo().then((infoRes) => {
      if (this._inviteSeq !== seq) return;
      if (infoRes && infoRes.ok && infoRes.data) {
        this.setData({ inviteCode: infoRes.data.inviteCode || '' });
      }
      // 游客或登录不可用：inviteCode 保持为空，分享仍可用（绑定在登录后完成）
    });
  },

  /**
   * 读取"本次进入小程序"的邀请码，覆盖三种进入场景：
   *   1) 冷启动点分享卡片：onLoad(options) 已暂存，这里同码会跳过（幂等）
   *   2) TabBar 页热启动点分享卡片：onLoad 不重入，只能靠 getEnterOptionsSync 取
   *   3) 从图标/其他页面进入：取不到参数，静默跳过
   */
  collectEnterInviteCode() {
    let code = '';
    try {
      if (typeof wx.getEnterOptionsSync === 'function') {
        const enter = wx.getEnterOptionsSync();
        code = (enter && enter.query && enter.query.inviteCode) || '';
      }
    } catch (e) {}
    if (!code) {
      try {
        const launch = typeof wx.getLaunchOptionsSync === 'function' ? wx.getLaunchOptionsSync() : null;
        code = (launch && launch.query && launch.query.inviteCode) || '';
      } catch (e) {}
    }
    this.stageInviteCode(code);
  },

  /**
   * 暂存邀请码（先到先得，按账号分区 + 会话校验）：
   *   - 只接受 4-16 位字母数字，其他一律忽略
   *   - 本账号已成功绑定 / 已确定性失败的码不再处理（防热启动反复触发）
   *   - 本账号已有待绑定邀请码时不覆盖（防后者盖掉前者）
   *   - 换账号后不会使用上一个账号遗留的暂存码（见 utils/invite-store）
   */
  stageInviteCode(rawCode) {
    inviteStore.stageCode(rawCode);
  },

  /** 标记邀请码已处理（成功或确定性失败）：只影响当前账号分区 */
  markInviteCodeProcessed(code) {
    inviteStore.markProcessed(code);
  },

  /** 登录成功后绑定分享带入的邀请码（服务端判定新人身份） */
  tryBindStoredInvite() {
    const page = this;
    // 优先走统一协调器：与 auth「登录成功事件」共用同一防重锁，
    // 避免 profile.onShow 与登录回调各发一次绑定请求。成功后刷新本页邀请/会员展示。
    if (inviteFlow && typeof inviteFlow.tryAutoBind === 'function') {
      return inviteFlow.tryAutoBind({
        onSuccess: function () {
          page.refreshInvite();
          page.refreshMembership();
        },
        onAlreadyBound: function () {
          page.refreshInvite();
        },
      });
    }

    // ---- 兜底（仅测试环境未加载协调器时）：与原行为一致 ----
    if (this._bindingInvite) return; // 同一次 onShow 不并发重复绑定

    const code = inviteStore.readBindableCode();
    if (!code) return;

    this._bindingInvite = true;
    inviteApi.bindInviteCode(code).then(
      (res) => {
        this._bindingInvite = false;
        if (res && res.ok) {
          this.markInviteCodeProcessed(code);
          // 注册成功并绑定后双方各得 3 天；发奖失败（deferred）由服务端补偿，不向用户报错
          wx.showToast({ title: '邀请成功！你和好友各获得3天会员', icon: 'success' });
          this.refreshInvite();
          return;
        }
        const error = (res && res.error) || {};
        // 网络类 / 登录不可用（如后端未配置微信登录）→ 保留邀请码，下次 onShow 再试；
        // 确定性失败（非新人/已绑定/自己/码无效/窗口已过）→ 标记已处理，不再重试
        const transient =
          error.type === 'network' ||
          error.type === 'timeout' ||
          error.type === 'server' ||
          error.type === 'auth' ||
          error.type === 'auth-unavailable';
        if (transient) return;
        this.markInviteCodeProcessed(code);
        // 已绑定过：如实提示邀请关系已建立，绝不宣称获得奖励
        if (error.code === 'ALREADY_BOUND') {
          wx.showToast({ title: '邀请关系已建立，无需重复绑定', icon: 'none' });
          return;
        }
        if (
          error.code === 'SELF_INVITE' ||
          error.code === 'NOT_NEW_USER' ||
          error.code === 'INVITE_CODE_INVALID' ||
          error.code === 'INVITE_WINDOW_CLOSED'
        ) {
          wx.showToast({ title: error.message || '邀请码无效', icon: 'none' });
        }
      },
      () => {
        this._bindingInvite = false; // 请求被拒：保留邀请码，下次 onShow 再试
      },
    );
  },

  /**
   * 读取本账号分区的档案（离线可用）
   *   - 未登录只读 guest 分区；已登录只读 u:<userId> 分区
   *   - 旧版全局 baby_profile 不属于任何账号，这里不读、不继承
   */
  loadLocalProfile() {
    const profile = profileStore.getProfile();
    this.applyProfileToView(profile);
  },

  /** 把档案对象同步到页面（null 表示本账号尚无档案，保留界面默认占位） */
  applyProfileToView(profile) {
    if (!profile) {
      this.setData({ hasLocalProfile: false });
      return;
    }
    const rawAge = profile.currentMonths !== undefined
      ? profile.currentMonths
      : (profile.months !== undefined ? profile.months : profile.age);
    const nextAge = (rawAge !== undefined && rawAge !== null && rawAge !== '')
      ? Number(rawAge)
      : this.data.babyAge;
    this.setData({
      hasLocalProfile: true,
      babyName: profile.name || this.data.babyName,
      babyAge: Number.isFinite(nextAge) ? nextAge : null
    });
  },

  /**
   * 服务器档案同步（只与当前账号分区交互）：
   * - 服务器有昵称且本分区为空 → 采用服务器值（月龄保持本分区已有值，绝不跨账号补）
   * - 本分区有昵称、服务器为空 → 上传本账号昵称
   * - 双方都有但不一致 → 保留本地（用户刚输入的内容优先），并推送到服务器
   * - 月龄只存本地：数据模型无该字段，禁止由生日反推，也禁止用别人的缓存补齐
   * - 响应返回时账号已切换 → 直接丢弃，不写入新账号分区
   */
  syncBabyFromServer() {
    const seq = (this._syncSeq || 0) + 1;
    this._syncSeq = seq;
    const requestScope = accountScope.getScope();
    this.setData({ syncHint: '' });

    babyApi.fetchBaby().then((res) => {
      if (this._syncSeq !== seq) return;
      // 账号变化：A→B / A→游客 丢弃；仅允许 guest→账号（请求期间完成登录）
      const currentScope = accountScope.getScope();
      if (!accountScope.isSameOwner(requestScope, currentScope)) return;

      if (!res || !res.ok) {
        const error = (res && res.error) || {};
        const isAuthIssue = error.type === 'auth' || error.type === 'auth-unavailable' || error.type === 'disabled';
        this.setData({
          sortSyncState: isAuthIssue ? 'idle' : 'error',
          syncHint: isAuthIssue ? '' : '档案同步失败，当前显示本地数据'
        });
        return;
      }

      const baby = res.data && res.data.baby;
      const serverName = baby && baby.nickname ? String(baby.nickname).trim() : '';
      const local = profileStore.readProfileForScope(currentScope);
      const localName = local && local.name ? local.name : '';

      // 本期规则：宝宝档案本地优先，不主动上传服务器。
      // 只做"服务器有、本地无"的单向只读回填；本地已有档案时一律以本地为准，
      // 不再把昵称回传服务器（历史云端数据保留不动）。
      if (serverName && !localName) {
        const merged = profileStore.saveProfileForScope(currentScope, { name: serverName });
        this.applyProfileToView(merged);
      }
      this.setData({ sortSyncState: 'ok' });
    });
  },

  pushNameToServer(name, scopeKey) {
    // 只允许把「当前账号」的昵称推到服务端；账号已切换时放弃，避免写入别人账号
    if (scopeKey && accountScope.getScope() !== scopeKey) return;
    babyApi.saveBaby({ nickname: name }).then((res) => {
      if (res && res.ok) return;
      const error = (res && res.error) || {};
      if (error.type === 'auth' || error.type === 'auth-unavailable' || error.type === 'disabled') return;
      this.setData({ sortSyncState: 'error', syncHint: '昵称已存本地，云端同步失败' });
    });
  },

  onNameInput(e) {
    const name = e.detail.value;
    this.setData({ babyName: name });
    // 本期规则：宝宝档案本地优先，不主动上传服务器。
    // 用户输入昵称只写本地存储，不再防抖回传云端。
    this.saveLocalProfile(name, this.data.babyAge);
  },

  openAgeModal() {
    vipModalPage.hideTabBar(this);
    this.setData({ showAgeModal: true });
  },

  closeAgeModal() {
    this.setData({ showAgeModal: false });
    // 引导仍展示时保持 TabBar 隐藏，避免月龄弹窗关闭后露出底部导航
    if (!this.data.showBabyGuide) vipModalPage.showTabBar(this);
  },

  selectMonth(e) {
    const raw = e.currentTarget.dataset.month;
    const month = Number(raw);
    if (!Number.isFinite(month) || month < 0 || month > 36) return;

    const scope = accountScope.getScope();
    accountScope.writeScoped(GUARDIAN_CONSENT_KEY, scope, true);
    this.applySelectedMonth(month);
  },

  /** 监护人已确认后写入月龄 */
  applySelectedMonth(month) {
    // 只有真正写入后才关闭弹窗，避免确认被取消时弹窗已关、月龄却没改
    this.setData({ babyAge: month, showAgeModal: false });
    // 引导仍展示时保持 TabBar 隐藏，选完月龄回到引导页继续操作
    if (!this.data.showBabyGuide) vipModalPage.showTabBar(this);
    this.saveLocalProfile(this.data.babyName, month);
    wx.showToast({ title: '月龄已更新', icon: 'success' });
  },

  /**
   * 写本地档案：只写当前账号分区，字段级合并
   *   - 只改昵称时保留原月龄；只改月龄时保留原昵称
   *   - 绝不写入旧版全局键 baby_profile（避免泄漏给下一个账号）
   */
  saveLocalProfile(name, age) {
    const patch = {};
    if (name !== undefined) patch.name = name;
    if (age !== undefined) patch.currentMonths = age;
    const saved = profileStore.saveProfile(patch);
    this.applyProfileToView(saved);
    return saved;
  },

  saveProfile(name, age) {
    this.saveLocalProfile(name, age);
  },

  /* ---------- 邀请新用户首次登录后的宝宝档案引导（一次性、不阻塞主流程） ---------- */

  /**
   * 尝试展示引导：仅当状态位显示「待引导」且账号分区无档案时展示一次。
   * 资格在展示前即被消费（持久化），因此页面切换 / 登录恢复 / 冷启动都不会重复弹出。
   */
  maybeShowBabyGuide() {
    if (this.data.showBabyGuide) return;
    if (!inviteOnboarding || typeof inviteOnboarding.claimGuide !== 'function') return;
    if (!inviteOnboarding.claimGuide()) return;
    vipModalPage.hideTabBar(this);
    this.setData({ showBabyGuide: true });
  },

  /**
   * 保存引导档案：完全复用现有月龄弹窗与 saveLocalProfile，
   * 昵称选填、月龄必填，只写当前账号分区，不上传、不迁移游客档案。
   */
  saveBabyGuide() {
    if (this.data.babyAge === null || this.data.babyAge === undefined || this.data.babyAge === '') {
      wx.showToast({ title: '请选择宝宝月龄', icon: 'none' });
      return;
    }
    this.saveLocalProfile(this.data.babyName, this.data.babyAge);
    if (inviteOnboarding && typeof inviteOnboarding.markDone === 'function') {
      inviteOnboarding.markDone();
    }
    this.setData({ showBabyGuide: false });
    vipModalPage.showTabBar(this);
    wx.showToast({ title: '宝宝档案已保存', icon: 'success' });
  },

  /** 稍后再说：标记已处理，不再重复弹出；仍可从原「宝宝档案」入口继续完善 */
  skipBabyGuide() {
    if (inviteOnboarding && typeof inviteOnboarding.markSkipped === 'function') {
      inviteOnboarding.markSkipped();
    }
    this.setData({ showBabyGuide: false });
    vipModalPage.showTabBar(this);
  },

  copyWeChat() {
    wx.setClipboardData({
      data: 'HiChengchen01',
      success: () => {
        wx.showToast({ title: '微信号已复制', icon: 'success' });
      }
    });
  },

  /** 邀请规则弹窗：复用月龄弹窗的遮罩与防冒泡模式，长内容由 scroll-view 内部滚动 */
  openInviteRules() {
    vipModalPage.hideTabBar(this);
    this.setData({ showInviteRules: true });
  },

  closeInviteRules() {
    this.setData({ showInviteRules: false });
    vipModalPage.showTabBar(this);
  },

  /** 意见反馈：弹窗输入 → 提交服务器（失败如实提示，不假装成功） */

  /** 玩伴权益说明：统一自定义弹窗（会员身份展示沿用 memberStatusText，不改变会员状态判断） */
  openRightsDetail() {
    vipModalPage.hideTabBar(this);
    this.setData({ showRightsModal: true });
  },

  closeRightsModal() {
    this.setData({ showRightsModal: false });
    vipModalPage.showTabBar(this);
  },

  /** 会员购买：唤起统一会员购买弹窗（开通/续费同一入口，独立会员页仍保留兼容） */
  openMembership() {
    vipModalPage.open(this);
  },

  handleCloseVipModal() {
    vipModalPage.close(this);
  },

  /** 支付成功且服务端确认到账：会员状态由组件刷新后，同步本页展示位 */
  onVipPurchased() {
    this.refreshMembership();
  },

  /**
   * 会员状态展示：仅以服务端返回为准（/api/public/membership/status）。
   * 一次请求同时驱动「右上角剩余天数」与「入口文案」，避免两个区域各自判断。
   * 请求失败时保持上一次展示，不臆测状态（尤其不能把历史会员当成当前会员）。
   */
  refreshMembership() {
    payApi.fetchMembershipStatus().then((res) => {
      if (!res || !res.ok) return;
      const data = res.data || {};
      const active = data.hasMembership === true;
      // 先读旧值再做判定：有效时把服务端到期时间落盘，失效后仍可区分"曾开通"
      const storedExpiry = readMemberExpiry();
      if (active && data.expiresAt) writeMemberExpiry(data.expiresAt);
      const state = resolveMemberEntryState({
        active: active,
        storedExpiry: storedExpiry,
        now: Date.now(),
      });
      this.setData({
        hasMembership: active,
        memberState: state,
        memberEntryText: MEMBER_ENTRY_TEXT[state],
        memberStatusText: active ? '会员剩余 ' + data.remainingDays + ' 天' : '免费体验版',
        memberValidityText: buildMemberValidityText({
          hasMembership: active,
          expiresAt: data.expiresAt,
          remainingDays: data.remainingDays,
        }),
      });
    });
  },

  openRedeemModal() {
    wx.showModal({
      title: '激活权益兑换码',
      placeholderText: '请输入兑换码',
      editable: true,
      confirmText: '立即激活',
      confirmColor: '#62AD78',
      success: (res) => {
        if (!res.confirm) return;
        const code = (res.content || '').trim();
        if (!code) {
          wx.showToast({ title: '请输入有效的兑换码', icon: 'none' });
          return;
        }
        wx.showLoading({ title: '兑换中…', mask: true });
        redeemApi
          .redeem(code)
          .then((result) => {
            wx.hideLoading();
            if (!result || !result.ok) {
              const message = (result && result.error && result.error.message) || '兑换失败，请稍后重试';
              // 用弹窗而非 toast：业务提示（格式/已使用/已过期）文字较长，toast 会截断
              wx.showModal({
                title: '兑换未成功',
                content: message,
                showCancel: false,
                confirmText: '我知道了',
                confirmColor: '#62AD78'
              });
              return;
            }
            // 服务端已入账：刷新会员状态，并给出明确到账反馈
            this.refreshMembership();
            wx.showModal({
              title: '兑换成功',
              content: '会员时长 +' + result.data.days + ' 天，已自动顺延到你的会员有效期。',
              showCancel: false,
              confirmText: '好的',
              confirmColor: '#62AD78'
            });
          })
          .catch(() => {
            wx.hideLoading();
            wx.showToast({ title: '网络异常，请稍后重试', icon: 'none' });
          });
      }
    });
  },

  /**
   * 协议入口：用户可主动再次打开《用户服务协议》与《隐私政策》全文。
   * 两个入口始终可用，不依赖微信隐私指引接口（该接口是否可用取决于基础库与后台配置）。
   */
  openPrivacy() {
    wx.showActionSheet({
      itemList: ['用户服务协议', '隐私政策'],
      success: (res) => {
        const type = res.tapIndex === 1 ? 'privacy' : 'service';
        wx.navigateTo({ url: '/pages/agreement/agreement?type=' + type });
      },
      // 用户取消不打扰
      fail: () => {}
    });
  },

  /**
   * 主动微信登录（2026-11-18 产品规则）：仅当用户在本页主动点击「微信登录」时触发。
   * - 不自动开启云端保存：cloudSaveEnabled 只读取当前账号分区的授权状态（默认关闭）。
   * - 不改变购买会员的原有登录流程；不因登录上传宝宝档案或历史足迹。
   * - 失败如实提示，保持 loggedIn=false，绝不让页面进入错误的已登录状态。
   */
  handleLogin() {
    if (this.data.loggedIn) return;
    wx.showLoading({ title: '登录中…', mask: true });
    auth.ensureLogin().then((res) => {
      wx.hideLoading();
      if (!res || !res.ok) {
        const message = (res && res.error && res.error.message) || '登录失败，请稍后重试';
        wx.showToast({ title: message, icon: 'none' });
        this.setData({ loggedIn: false, cloudSaveEnabled: false });
        return;
      }
      // 登录成功：刷新登录态与授权展示（授权默认关闭），随后恢复该账号的服务端只读同步
      this.setData({
        loggedIn: true,
        cloudSaveEnabled: cloudConsent.isCloudSaveEnabled()
      });
      this.syncBabyFromServer();
      this.tryBindStoredInvite();
      this.refreshInvite();
      this.refreshMembership();
      wx.showToast({ title: '登录成功', icon: 'success' });
    });
  },

  /**
   * 退出登录（新规则）：只清除登录态，不删除任何本地宝宝档案/足迹，
   * 不删除其他账号数据，也不上传任何本地数据。退出后回到游客分区继续可用。
   */
  handleLogout() {
    wx.showModal({
      title: '退出登录',
      content: '退出后仍可以游客身份浏览和记录。退出不会删除已保存的宝宝档案和成长足迹，也不等于注销账号。',
      confirmText: '退出登录',
      confirmColor: '#62AD78',
      success: (res) => {
        if (!res.confirm) return;
        auth.clearToken();
        this.setData({
          loggedIn: false,
          cloudSaveEnabled: false,
          memberState: 'free',
          hasMembership: false,
          memberValidityText: '',
          memberStatusText: '免费体验版',
          sortSyncState: 'idle',
          syncHint: ''
        });
        wx.showToast({ title: '已退出登录', icon: 'success' });
      }
    });
  },

  /**
   * 云端保存授权开关：与会员购买协议同意完全分开的独立交互。
   * 开启时用单次合并弹窗同时完成：① 完整足迹上传范围告知 ② 儿童个人信息监护人确认。
   */
  handleCloudSaveToggle() {
    if (!this.data.loggedIn) {
      wx.showToast({ title: '请先登录后再设置', icon: 'none' });
      return;
    }
    if (this.data.cloudSaveEnabled) {
      // 撤回授权：停止后续完整足迹上传；已上传数据按法律与用户请求另行处理
      wx.showModal({
        title: '关闭云端保存',
        content: '关闭后将停止上传完整成长足迹，本地记录不受影响。已上传的数据如需删除，请联系客服处理。',
        confirmText: '确认关闭',
        confirmColor: '#62AD78',
        success: (res) => {
          if (!res.confirm) return;
          cloudConsent.revoke();
          this.setData({ cloudSaveEnabled: false });
          wx.showToast({ title: '已关闭云端保存', icon: 'success' });
        }
      });
      return;
    }
    // 开启：单步合并告知（云端保存范围 + 儿童个人信息监护人确认），避免连续调两次原生 showModal 被部分微信版本吞掉
    wx.showModal({
      title: '开启云端保存与监护人确认',
      content: '开启后，完整成长足迹（活动名称、打卡日期、本次陪伴秒数（用于有效参与核验）、按完整分钟记录的展示时长、完成次数、心情与封面等）及宝宝档案将保存至你的账号云端，用于备份与跨设备查看。\n\n宝宝月龄、昵称及陪伴记录属于不满14周岁儿童个人信息，请确认你是宝宝的父母或监护人并同意上述处理。',
      confirmText: '我是监护人，确认开启',
      confirmColor: '#62AD78',
      success: (res) => {
        if (!res.confirm) return;
        const result = cloudConsent.grant();
        if (!result.ok) {
          wx.showToast({ title: '登录状态异常，请重试', icon: 'none' });
          return;
        }
        this.setData({ cloudSaveEnabled: true });
        wx.showToast({ title: '已开启云端保存', icon: 'success' });
      }
    });
  },

  openFeedback() {
    if (this._feedbackSubmitting) return;

    wx.showModal({
      title: '意见反馈',
      editable: true,
      placeholderText: '告诉我们遇到的问题或想要的功能',
      confirmText: '提交',
      cancelText: '取消',
      success: (res) => {
        if (!res.confirm) return;
        const content = (res.content || '').trim();
        if (!content) {
          wx.showToast({ title: '请先填写反馈内容', icon: 'none' });
          return;
        }
        this.submitFeedback(content);
      }
    });
  },

  submitFeedback(content) {
    // 防重复提交：请求未返回前再次触发直接忽略
    if (this._feedbackSubmitting) return;
    this._feedbackSubmitting = true;
    wx.showLoading({ title: '提交中', mask: true });
    feedbackApi.submitFeedback({ type: 'suggestion', content: content }).then((res) => {
      wx.hideLoading();
      this._feedbackSubmitting = false;
      if (res && res.ok) {
        wx.showToast({ title: '反馈已提交，谢谢！', icon: 'success' });
        return;
      }
      const error = (res && res.error) || {};
      wx.showToast({
        title: error.message || '提交失败，请稍后重试',
        icon: 'none'
      });
    });
  },

  /**
   * 清空档案（只清当前账号的档案分区）
   *
   * 明确不做的事（安全约束）：
   *   - 不调用 wx.clearStorageSync：会连带删掉登录态、其他账号档案、会员记录
   *   - 不删除任何成长足迹：旧足迹可能归属未确认，误删不可恢复
   *   - 不影响其他账号的分区数据
   */
  handleReset() {
    wx.showModal({
      title: '确认清空',
      content: '确定要清空当前账号的宝宝档案吗？成长足迹会保留，不会被删除。',
      confirmColor: '#E06D53',
      success: (res) => {
        if (res.confirm) {
          profileStore.clearProfile();
          this.setData({
            babyName: '',
            babyAge: null,
            hasLocalProfile: false,
            sortSyncState: 'idle',
            syncHint: ''
          });
          // 本期规则：宝宝档案本地优先，清空只作用于本地存储，不回传服务器。
          // 服务器历史数据保留不动，不做删除/覆盖。
          wx.showToast({ title: '已清空当前档案', icon: 'success' });
        }
      }
    });
  },

  preventBubble() {}
});
