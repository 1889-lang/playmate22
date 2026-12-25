const activityApi = require('../../utils/activity-api');
const vipModalPage = require('../../utils/vip-modal-page');
const babyApi = require('../../utils/baby-api');
const profileStore = require('../../utils/profile-store');
const accountScope = require('../../utils/account-scope');
const auth = require('../../utils/auth');
const payApi = require('../../utils/pay-api');
const inviteStore = require('../../utils/invite-store');
const inviteApi = require('../../utils/invite-api');
const inviteFlow = require('../../utils/invite-flow');
const activityShare = require('../../utils/activity-share');
const recommendation = require('../../utils/recommendation');

/** 活动分享落地页：详情页/打卡页分享均落回今日推荐，由其按 activityId 打开对应详情 */
const ACTIVITY_SHARE_LANDING = '/pages/index/index';

const cleanTitle = (title) => {
  if (!title) return '';
  return title.replace(/[(（][^)）]*[)）]/g, '').trim();
};

/**
 * 今日推荐封面：与活动列表共用同一套映射（utils/activity-cover.resolveCoverUrl），
 * 该函数带记忆化，同一活动全站恒返回同一个 URL 字符串，
 * 图片组件才能命中同一份缓存，不会把同一张图重新下载一遍。
 * 匹配不到素材时返回空串，由页面显示中性占位，不用无关默认图冒充。
 */
const getCoverImage = (act) => {
  if (!act) return '';
  const { resolveCoverUrl } = require('../../utils/activity-cover');
  return resolveCoverUrl(act);
};

Page({
  data: {
    profile: null,
    currentActivity: null,
    backupActivities: [],
    isModalOpen: false,
    selectedActivity: null,
    isPolaroidOpen: false,
    currentRecord: null,
    // 统一会员购买弹窗
    isVipModalOpen: false,
    /** 首页 VIP 徽章：与个人中心同源，只认服务端 hasMembership；游客恒为 false */
    hasMembership: false,
    // 封面加载态：{ [活动id]: 'ok' | 'error' }，用于显示占位骨架 / 失败兜底
    coverStates: {},
    // 详情加载状态：idle | loading | ok | locked(403) | notfound(404) | error(网络/超时)
    detailState: 'idle',
    detailMessage: '',
    detailCode: '',
    detailActivityId: '',
    /** 本人邀请码（仅登录态异步获取，供「邀请好友一起玩」分享路径携带；游客为空） */
    shareInviteCode: '',
    /** 状态选玩法：U/E/L/H 四状态，结果只来自服务端已审核免费列表 */
    stateEntryOpen: false,
    stateTabs: [
      { key: 'U', label: '不知道玩什么', hint: '找点通用灵感', icon: '🌿' },
      { key: 'E', label: '精力旺盛', hint: '动一动释放精力', icon: '⚡' },
      { key: 'L', label: '烦躁，想低刺激', hint: '安静一点慢慢来', icon: '🌙' },
      { key: 'H', label: '换个人来陪', hint: '接手也能直接玩', icon: '🤝' }
    ],
    activeState: 'U',
    activeStateLabel: '不知道玩什么',
    activeStateHint: '找点通用灵感',
    stateAgeLabel: '',
    stateRecommendations: [],
    stateEmptyMessage: '',
    stateEmptyCode: '',
    stateEmptyTitle: '',
    stateEmptyDesc: '',
    stateEmptyAction: '',
    stateEmptyActionText: '',
    // 兼容首版字段：始终与 stateRecommendations / stateEmptyMessage 同步
    uRecommendations: [],
    uEmptyMessage: '',
    stateSourceStatus: 'idle'
  },

  onLoad(options) {
    // 冷启动点分享卡片：落地参数在 options 中；暂存邀请码 + 记住要打开的活动
    this.applyShareLanding(options);
  },

  onShow() {
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      this.getTabBar().setData({ selected: 0 });
    }
    // 兜底恢复 TabBar（onHide 已复位弹窗，此处防支付中断等异常导致的常驻隐藏）
    vipModalPage.showTabBar(this);
    // 注意：这里不再重置 isPolaroidOpen。
    // wx.chooseMedia 打开原生相册会让页面 onHide→onShow，旧逻辑会把刚打开的拍立得弹层直接关掉。
    this.setData({
      isModalOpen: false,
      detailState: 'idle',
      detailMessage: '',
      detailCode: '',
      detailActivityId: ''
    });
    this.initHomeData();
    // 热启动：TabBar 页点分享卡片不重入 onLoad，从「本次进入参数」补取活动ID与邀请码。
    // 冷启动 onLoad 已取过，这里按 key 去重，不会重复暂存或重复弹详情。
    this.collectActivityShareLanding();
    // 活动分享落地：打开对应活动详情（好友未登录也能看，登录后详情仍在，不强制跳个人中心）
    this.consumePendingShareActivity();
  },

  initHomeData() {
    // 只读「当前登录身份」分区的档案：未登录时读 guest，不读上一个账号的分区
    const profile = profileStore.getProfile();
    this.setData({ profile });
    // 本期规则：未登录用户正常浏览公开内容，绝不因"恢复档案/查会员状态"静默触发微信登录。
    // 仅当本地已有有效登录态时才做这两项服务端调用；游客直接使用本地数据。
    const session = auth.getSession();
    if (session && session.loggedIn) {
      // 宝宝档案缓存恢复：本地为空但服务端已有档案时回写（只写当前账号分区）
      if (!profile) this.restoreProfileFromServer();
      // VIP 徽章只读服务端会员状态，与个人中心同一接口、同一字段；
      // 仅用于展示，不参与任何入口门控，也不触发静默登录。
      this.refreshMembershipStatus();
      // 本人邀请码：仅登录态读取，供「邀请好友一起玩」分享路径携带。
      // 取码失败不影响浏览与其它功能；游客不取码、不登录。
      this.refreshShareInviteCode();
    } else {
      // 游客 / 已退出：徽章立即消失，绝不为了展示而静默登录
      this.setData({ hasMembership: false, shareInviteCode: '' });
    }
    // 首页右上角建档入口仍保持移除；宝宝档案在「宝宝档案」Tab 内维护，
    // 活动开始前的建档门槛逻辑保持不变。

    // 状态选玩法：每次回到首页都重新取服务端权威列表，未就绪前不展示任何状态推荐
    this.setData({
      stateEntryOpen: false,
      activeState: 'U',
      stateRecommendations: [],
      stateEmptyMessage: '',
      stateEmptyCode: '',
      stateEmptyTitle: '',
      stateEmptyDesc: '',
      stateEmptyAction: '',
      stateEmptyActionText: '',
      stateAgeLabel: '',
      uRecommendations: [],
      uEmptyMessage: '',
      stateSourceStatus: 'loading'
    });

    // 1) 本地正式数据中的已审核活动：同步渲染，首屏不等待网络
    this.applyActivityList(activityApi.getLocalApprovedActivities());

    // 2) 上一次成功请求的缓存（可能已过期，仅用于尽快纠正列表）
    const cached = activityApi.getCachedActivities();
    if (cached && cached.ok && cached.data && cached.data.items.length) {
      this.applyActivityList(cached.data.items);
    }

    // 3) 服务器接口：成功才覆盖；失败静默保留当前列表
    activityApi.fetchApprovedActivities({ force: true }).then((res) => {
      if (res && res.ok && res.data && res.data.items && res.data.items.length) {
        this.applyActivityList(res.data.items);
      }
      // 状态推荐只取本次服务端成功响应；缓存与本地兜底只服务每日推荐，不参与 U 推荐
      this.applyServerStateSource(res);
    });
  },

  /**
   * 记录服务端活动列表是否可用于状态推荐。
   * 失败或空列表都记为 error，首页显示安全空态，绝不用本地无收费字段的数据补位。
   */
  applyServerStateSource(res) {
    const ok = !!(res && res.ok && res.data && Array.isArray(res.data.items));
    this._stateServerItems = ok ? res.data.items : [];
    this.setData({ stateSourceStatus: ok ? 'ready' : 'error' });
    // 用户可能在 loading 期间已经点开状态结果；服务端返回后必须原地刷新，不能一直停在加载态。
    if (this.data.stateEntryOpen) this.renderActiveState();
  },

  /**
   * 首页 VIP 徽章的会员状态：只认服务端 /membership/status 的 hasMembership，
   * 与个人中心完全同源；不在本地按到期时间推算，请求失败 / 换账号一律不显示。
   */
  refreshMembershipStatus() {
    const seq = (this._memberSeq || 0) + 1;
    this._memberSeq = seq;
    const requestScope = accountScope.getScope();
    payApi.fetchMembershipStatus().then((res) => {
      if (this._memberSeq !== seq) return;
      if (!accountScope.isSameOwner(requestScope, accountScope.getScope())) return;
      if (!res || !res.ok || !res.data) return;
      this.setData({ hasMembership: res.data.hasMembership === true });
    });
  },

  /* ---------- 活动分享「邀请好友一起玩同款活动」 ----------
   * 严格复用现有邀请码与登录绑定链路，不新建奖励系统：
   *   · 分享路径 = /pages/index/index?activityId=xxx&inviteCode=yyy
   *   · 邀请码来自 /invite/info（仅登录态异步缓存），游客分享不带码、不触发登录
   *   · 好友打开链接：暂存邀请码 → 打开对应活动详情 → 登录后由 invite-flow 自动绑定发奖
   */

  /** 仅登录态异步获取本人邀请码，缓存给 onShareAppMessage 同步读取 */
  refreshShareInviteCode() {
    const seq = (this._shareCodeSeq || 0) + 1;
    this._shareCodeSeq = seq;
    inviteApi.fetchInviteInfo().then((res) => {
      if (this._shareCodeSeq !== seq) return;
      if (res && res.ok && res.data && res.data.inviteCode) {
        this.setData({ shareInviteCode: res.data.inviteCode });
      }
    });
  },

  /**
   * 应用一次分享落地参数：暂存邀请码（复用 invite-store 的 24h + 账号归属校验），
   * 记住要打开的活动 ID。按 activityId+inviteCode 组合去重，重复 onShow 不重复处理。
   */
  applyShareLanding(query) {
    const parsed = activityShare.parseShareQuery(query);
    if (!parsed.activityId && !parsed.inviteCode) return;
    const key = parsed.activityId + '|' + parsed.inviteCode;
    if (this._shareLandingKey === key) return;
    this._shareLandingKey = key;
    if (parsed.inviteCode) inviteStore.stageCode(parsed.inviteCode);
    this._pendingShareActivityId = parsed.activityId || '';
    // 已登录的好友打开链接：本次不产生登录事件，主动尝试一次绑定（内部防重 + 服务端幂等）。
    // 未登录则仅暂存，等真实登录成功后由 app.js 全局订阅的 invite-flow 自动绑定。
    const session = auth.getSession();
    if (session && session.loggedIn && parsed.inviteCode) {
      inviteFlow.tryAutoBind();
    }
  },

  /** 热启动补取：TabBar 页点分享卡片不重入 onLoad */
  collectActivityShareLanding() {
    let query = null;
    try {
      if (typeof wx.getEnterOptionsSync === 'function') {
        query = (wx.getEnterOptionsSync() || {}).query || null;
      }
    } catch (e) {}
    if (!query) {
      try {
        const launch = typeof wx.getLaunchOptionsSync === 'function' ? wx.getLaunchOptionsSync() : null;
        query = (launch && launch.query) || null;
      } catch (e) {}
    }
    this.applyShareLanding(query);
  },

  /** 消费待打开活动：打开详情即清空，避免切 Tab 回来重复弹窗 */
  consumePendingShareActivity() {
    const id = this._pendingShareActivityId;
    if (!id) return;
    this._pendingShareActivityId = '';
    this.loadActivityDetail(id);
  },

  /**
   * 微信分享：右上角菜单 / 详情页「邀请好友一起玩」/ 拍立得「邀请好友一起玩」
   * 三条入口共用。当前活动优先取详情弹窗，其次取拍立得草稿记录，最后取首页主推。
   */
  onShareAppMessage() {
    const d = this.data;
    const fromRecord = d.isPolaroidOpen && d.currentRecord;
    const activity = fromRecord
      ? { id: d.currentRecord.activityId, title: d.currentRecord.activityTitle, coverImage: d.currentRecord.coverImage }
      : (d.selectedActivity || d.currentActivity || {});
    return activityShare.buildActivityShareContent(activity, d.shareInviteCode || '', ACTIVITY_SHARE_LANDING);
  },

  /** 首页 VIP 徽章 → 现有个人中心 Tab，不新增页面、不改 TabBar 结构 */
  goToProfile() {
    wx.switchTab({ url: '/pages/profile/profile' });
  },

  /**
   * 宝宝档案缓存恢复（仅当前账号分区为空时触发）：
   * 服务端已有档案昵称则回写当前账号分区，结构与档案页一致（{name}；
   * 月龄服务端无字段，不编造，留待档案页确认/更新）。
   * 服务端失败或无档案：保留本地现状（本就为空），绝不覆盖/清空已有档案。
   */
  restoreProfileFromServer() {
    const seq = (this._profileRestoreSeq || 0) + 1;
    this._profileRestoreSeq = seq;
    // 记录发起请求时的分区：响应回来时若账号已切换，本次结果必须丢弃
    const requestScope = accountScope.getScope();
    babyApi.fetchBaby().then((res) => {
      if (this._profileRestoreSeq !== seq) return; // 旧请求，丢弃
      if (!res || !res.ok) {
        return;
      }
      // 账号变化：A→B / A→游客 一律丢弃；仅允许 guest→账号（请求期间完成自动登录）
      const currentScope = accountScope.getScope();
      if (!accountScope.isSameOwner(requestScope, currentScope)) {
        return;
      }
      const baby = res.data && res.data.baby;
      const name = baby && baby.nickname ? String(baby.nickname).trim() : '';
      if (!name) {
        return;
      }
      if (profileStore.readProfileForScope(currentScope)) {
        return; // 期间已被其他流程写入，不覆盖
      }
      const profile = profileStore.saveProfileForScope(currentScope, { name: name });
      this.setData({ profile: profile });
    });
  },

  /**
   * 用给定列表重置首页推荐位
   *
   * 每日推荐只推荐免费活动（产品规则 2026-11-20）：
   *   先在候选池入口过滤「已审核 approved + 明确 free + 无付费专题门槛」，
   *   再从动态候选池中直接取第一条作为主推、其余作为备选。
   *   严禁写死任何活动 ID：新增 approved + free 活动会自动进池，
   *   收费类型/审核状态变化后会自动退出候选池，推荐位随之更新。
   *   绝不拿 vip / NULL / 付费专题 / 未审核活动补位。
   * 本地 / 缓存 / 服务端三条数据来源都汇入这里；过滤后为空则 data.currentActivity
   * 为 null，wxml 展示空状态。筛选只作用于推荐位，不改写活动收费属性，
   * 也不影响活动宝库与服务端权限判定。
   */
  applyActivityList(rawList) {
    const list = activityApi.filterHomeRecommended(rawList).map((act) => {
      const coverImage = getCoverImage(act);
      return {
        ...act,
        coverImage,
        hasCover: !!coverImage,
        cleanTitle: cleanTitle(act.title),
        friendlyIntro: '和宝宝一起进行有趣的互动，在轻松陪伴中发现探索的小美好。'
      };
    });

    this._activityPool = list;

    // 纯动态选取：候选池第一条为主推，其余为备选；不写死任何活动 ID。
    const currentActivity = list[0] || null;
    const backupActivities = list.slice(1, 4);

    this.setData({
      currentActivity,
      backupActivities
    });
  },

  /** 当前选中状态的展示文案 */
  getStateCopy(state) {
    const found = (this.data.stateTabs || []).find((item) => item.key === state);
    return found || { label: recommendation.STATE_LABELS[state] || state, hint: '' };
  },

  /** 统一渲染当前状态，入口点击与服务端异步返回都走这里，避免出现两套状态逻辑 */
  renderActiveState() {
    const state = this.data.activeState || 'U';
    const profile = profileStore.getProfile();
    const months = profile && profile.currentMonths !== undefined ? profile.currentMonths : null;
    const result = recommendation.buildRecommendations({
      state: state,
      months: months,
      activities: this._stateServerItems || [],
      sourceStatus: this.data.stateSourceStatus
    });
    const copy = this.getStateCopy(state);
    const items = result.items || [];
    const actionText = {
      profile: '去选择宝宝月龄',
      library: '去活动宝库看看',
      retry: '重新加载'
    };
    this.setData({
      activeState: state,
      activeStateLabel: copy.label,
      activeStateHint: copy.hint,
      stateAgeLabel: result.ageBand || '',
      stateRecommendations: items,
      stateEmptyMessage: result.message || '',
      stateEmptyCode: result.emptyCode || '',
      stateEmptyTitle: result.emptyTitle || '',
      stateEmptyDesc: result.emptyDesc || '',
      stateEmptyAction: result.emptyAction || '',
      stateEmptyActionText: actionText[result.emptyAction] || '',
      uRecommendations: items,
      uEmptyMessage: result.message || ''
    });
  },

  /** 首页状态入口：U/E/L/H 四状态共用同一入口与结果区 */
  handleStateEntryTap(e) {
    const state = (e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.state) || 'U';
    this.setData({ stateEntryOpen: true, activeState: state });
    this.renderActiveState();
  },

  /** 收起状态结果，保留首页原有每日推荐布局 */
  handleCloseStateEntry() {
    this.setData({ stateEntryOpen: false });
  },

  /** 空态操作只路由到现有页面或重试当前公开列表，不创造推荐数据 */
  handleStateEmptyAction() {
    const action = this.data.stateEmptyAction;
    if (action === 'profile') {
      wx.switchTab({ url: '/pages/profile/profile' });
      return;
    }
    if (action === 'library') {
      this.goToLibrary();
      return;
    }
    if (action === 'retry') this.handleRetryStateSource();
  },

  /** 重试状态推荐来源；不触碰每日推荐候选池，也不使用本地无收费字段数据补位 */
  handleRetryStateSource() {
    this.setData({
      stateSourceStatus: 'loading',
      stateRecommendations: [],
      stateEmptyMessage: recommendation.EMPTY_MESSAGES.loading,
      stateEmptyCode: 'loading',
      stateEmptyTitle: '',
      stateEmptyDesc: '',
      stateEmptyAction: '',
      stateEmptyActionText: ''
    });
    activityApi.fetchApprovedActivities({ force: true }).then((res) => {
      this.applyServerStateSource(res);
    });
  },

  /**
   * 详情加载期间的最小元信息（标题/类别/封面）。
   * 只用于 loading / 403 / 404 / error 状态下的弹窗标题栏，
   * 绝不携带 steps 等完整内容字段，避免本地数据泄漏被锁定的详情。
   */
  buildActivityBrief(id) {
    const pool = this._activityPool || [];
    const found = pool.find(a => String(a.id) === String(id)) || {};
    return {
      id: String(id),
      title: found.cleanTitle || found.title || '',
      category: found.category || '',
      coverImage: found.coverImage || ''
    };
  },

  /**
   * 打开活动详情：先进入 loading，再请求服务器完整详情。
   * - 200 → 使用服务器内容（fetchActivityDetail 内部仅在成功时用本地补空字段）
   * - 403 → 只显示付费提示，保留活动 ID，不展示任何本地完整内容
   * - 404 → 显示不存在/已下架，不回退本地
   * - 网络错误/超时 → 显示重试，不伪装成功
   * 通过自增序号丢弃过期响应，避免连续点击不同活动时串台。
   */
  loadActivityDetail(rawId) {
    const id = String(rawId || '');
    if (!id) return;

    const seq = (this._detailSeq || 0) + 1;
    this._detailSeq = seq;

    this.setData({
      isModalOpen: true,
      isPolaroidOpen: false,
      detailState: 'loading',
      detailMessage: '',
      detailCode: '',
      detailActivityId: id,
      selectedActivity: this.buildActivityBrief(id)
    });

    activityApi.fetchActivityDetail(id).then((res) => {
      // 已切换到其他活动或已关闭弹窗：丢弃过期响应
      if (this._detailSeq !== seq) return;

      if (res && res.ok && res.data && res.data.activity) {
        this.setData({
          detailState: 'ok',
          detailMessage: '',
          detailCode: '',
          selectedActivity: res.data.activity
        });
        return;
      }

      const error = (res && res.error) || {};
      const body = error.body || {};

      if (error.statusCode === 403) {
        this.setData({
          detailState: 'locked',
          detailCode: error.code || body.code || 'ENTITLEMENT_REQUIRED',
          detailMessage: body.message || '该活动属于付费主题，解锁后可查看完整内容',
          selectedActivity: this.buildActivityBrief(id)
        });
        return;
      }

      if (error.statusCode === 404) {
        this.setData({
          detailState: 'notfound',
          detailCode: error.code || body.code || 'NOT_FOUND',
          detailMessage: body.message || '活动不存在或已下架',
          selectedActivity: this.buildActivityBrief(id)
        });
        return;
      }

      // 当前环境整体未启用接口（trial/release 且正式地址未就绪）：保留原有本地详情兜底，
      // 但用提示文案显式标注离线来源，与 403/404/网络错误严格区分
      if (error.type === 'disabled') {
        const local = activityApi.findLocalById(id);
        if (local) {
          const detail = activityApi.mergeActivityDetail(local);
          detail.coverImage = getCoverImage(detail);
          this.setData({
            detailState: 'ok',
            detailCode: 'OFFLINE_LOCAL',
            detailMessage: '当前展示离线内容，在线解锁状态以服务器为准',
            selectedActivity: detail
          });
          return;
        }
      }

      this.setData({
        detailState: 'error',
        detailCode: error.type || '',
        detailMessage: error.message || '网络连接失败',
        selectedActivity: this.buildActivityBrief(id)
      });
    });
  },

  /** 网络错误后的手动重试（loading 状态下按钮不渲染，天然防重复点击） */
  handleRetryDetail() {
    if (this.data.detailActivityId) {
      this.loadActivityDetail(this.data.detailActivityId);
    }
  },

  /** 会员锁定玩法：关闭详情弹层，唤起统一会员购买弹窗（同时隐藏 TabBar） */
  openVipModal() {
    vipModalPage.open(this, { isModalOpen: false });
  },

  /**
   * 锁定态统一入口（服务端 403 的 code 决定走向）：
   *   - THEME_PURCHASE_REQUIRED → 提示购买主题（本期无真实购买入口，只做明确说明）
   *   - 其余（MEMBERSHIP_REQUIRED 等）→ 唤起现有会员购买弹窗
   */
  handleLockAction() {
    if (this.data.detailCode === 'THEME_PURCHASE_REQUIRED') {
      wx.showModal({
        title: '付费主题活动',
        content: '该活动属于付费主题，需单独购买对应主题后参与，会员不自动包含主题权益。主题购买功能暂未开放，敬请期待。',
        showCancel: false,
        confirmText: '知道了'
      });
      return;
    }
    this.openVipModal();
  },

  /** 页面隐藏（如 switchTab 离开）：强制复位会员弹窗 + 恢复 TabBar，防止状态跨 Tab 残留 */
  onHide() {
    vipModalPage.forceCloseOnPageHide(this);
  },

  onUnload() {
    vipModalPage.showTabBar(this);
  },

  handleCloseVipModal() {
    vipModalPage.close(this);
    // 组件在「会员已开通」提示展示后自动关闭；此时再加载原活动详情（已解锁可直接查看）
    if (this._reloadDetailAfterVip) {
      const id = this._reloadDetailAfterVip;
      this._reloadDetailAfterVip = '';
      if (id && id === this.data.detailActivityId) {
        this.loadActivityDetail(id);
      }
    }
  },

  /** 支付成功且服务端确认到账：会员状态已由组件刷新，等待自动关闭后再刷新原页面数据 */
  onVipPurchased() {
    // 购买/续费成功后服务端已确认到账：同步刷新徽章，与个人中心展示保持一致
    this.refreshMembershipStatus();
    this._reloadDetailAfterVip = this.data.detailActivityId;
  },

  handleSelectActivity(e) {
    this.loadActivityDetail(e.currentTarget.dataset.id);
  },

  /**
   * 记录这次陪玩：直接进入现有拍立得/心情反馈/打卡确认流程。
   * 只生成待编辑的草稿记录，不写本地足迹、不建参与凭证、不记任何开始/结束时间。
   * 真正的落库只发生在拍立得组件内用户点击「保存纪念卡」时。
   */
  handleRecordPlay(e) {
    const detail = (e && e.detail) || {};
    const dataset = (e && e.currentTarget && e.currentTarget.dataset) || {};
    let act = detail.activity || null;
    if (!act && dataset.id) {
      act = (this._activityPool || []).find((a) => String(a.id) === String(dataset.id))
        || this.data.currentActivity;
    }
    if (!act) act = this.data.selectedActivity || this.data.currentActivity;
    if (!act) return;

    // 建档门槛沿用原有规则（与是否登录无关，只读当前身份分区，不触发静默登录）
    if (!profileStore.getProfile()) {
      wx.showModal({
        title: '先完善宝宝档案',
        content: '记录陪玩前，需要先选择宝宝月龄，以便推荐合适的活动。无需登录，在本机即可完成。',
        confirmText: '去建档',
        confirmColor: '#62AD78',
        success: (res) => {
          if (res.confirm) wx.switchTab({ url: '/pages/profile/profile' });
        }
      });
      return;
    }

    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');

    // 打卡数据结构保持原样；时长/凭证相关字段留空，不再由开始/结束计时产生。
    const record = {
      id: 'footprint_' + Date.now(),
      date: `${y}-${m}-${day}`,
      activityId: act.id || '',
      activityTitle: act.title || act.cleanTitle || '',
      coverImage: act.coverImage,
      durationMinutes: null,
      durationSeconds: null,
      totalCount: 1,
      timestamp: Date.now(),
      sessionId: ''
    };

    this.setData({
      selectedActivity: act,
      isModalOpen: false,
      detailState: 'idle',
      currentRecord: record,
      isPolaroidOpen: true
    });
  },

  handleCloseModal() {
    // 关闭即作废在途请求，避免关闭后响应回来又改写状态
    this._detailSeq = (this._detailSeq || 0) + 1;
    this.setData({
      isModalOpen: false,
      selectedActivity: null,
      detailState: 'idle',
      detailMessage: '',
      detailCode: '',
      detailActivityId: ''
    });
  },

  /**
   * 关闭拍立得弹窗：只收起弹层。
   * 未点击「保存」就关闭（× / 遮罩 / 返回）一律不落库，
   * 落库只发生在组件内的 handleSaveFootprint。
   */
  handleClosePolaroid() {
    this.setData({ isPolaroidOpen: false, currentRecord: null });
  },

  goToLibrary() {
    wx.switchTab({ url: '/pages/vault/vault' });
  },

  /**
   * 封面加载失败：只标记该条为 error，由样式呈现中性占位，
   * 不清空 src（清空会导致下次渲染又发一次注定失败的请求）。
   */
  handleCoverError(e) {
    const id = (e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.id) || '';
    if (!id) return;
    const states = Object.assign({}, this.data.coverStates);
    if (states[id] === 'error') return;
    states[id] = 'error';
    this.setData({ coverStates: states });
  },

  /** 封面加载完成：用于褪掉骨架占位，避免图片从无到有时闪一下灰块 */
  handleCoverLoad(e) {
    const id = (e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.id) || '';
    if (!id) return;
    if (this.data.coverStates[id] === 'ok') return;
    const states = Object.assign({}, this.data.coverStates);
    states[id] = 'ok';
    this.setData({ coverStates: states });
  }
});
