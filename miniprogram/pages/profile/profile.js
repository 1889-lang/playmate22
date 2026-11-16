const babyApi = require('../../utils/baby-api');
const feedbackApi = require('../../utils/feedback-api');
const inviteApi = require('../../utils/invite-api');
const payApi = require('../../utils/pay-api');
const redeemApi = require('../../utils/redeem-api');

const PROFILE_KEY = 'baby_profile';
const NAME_SYNC_DELAY = 700;
/** 分享链接带入的邀请码在本地暂存键（登录成功后向服务端绑定，不只依赖本地判定） */
const INVITE_CODE_KEY = 'pm_invite_code';
/** 已处理过的邀请码（绑定成功 / 确定性失败），避免热启动反复触发同一码 */
const INVITE_DONE_KEY = 'pm_invite_done_code';

/** 邀请任务状态文案（双方各得：好友的 7 天与我的 7 天分别判定） */
function inviteStatusText(item) {
  if (item.status === 'completed') {
    if (item.inviterRewarded) return '已完成 · 双方各得 7 天';
    if (item.inviterSkipReason === 'monthly_limit') return '好友已得 7 天 · 你本月额度已满';
    return '已完成';
  }
  if (item.status === 'expired') return '已过期';
  return '进行中';
}

Page({
  data: {
    babyName: '小芽芽',
    babyAge: 7,
    showAgeModal: false,
    // 服务器档案同步状态：idle(游客/未同步) | syncing | ok | error
    sortSyncState: 'idle',
    syncHint: '',
    // 邀请好友卡片
    inviteCode: '',
    inviteLoaded: false,
    inviteTotal: 0,
    inviteInProgress: 0,
    inviteCompleted: 0,
    inviteMonthlyUsed: 0,
    inviteMonthlyLimit: 3,
    inviteMonthlyLeft: 3,
    inviteRulesOpen: false,
    inviteItems: [],
    // 会员状态（只读服务端结果，不在本地推算到期时间）
    memberStatusText: '免费体验版',
    hasMembership: false
  },

  onLoad(options) {
    // 分享链接携带的邀请码：先落本地暂存，登录成功后向服务端绑定
    this.stageInviteCode(options && options.inviteCode);
  },

  onShow() {
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      this.getTabBar().setData({ selected: 3 });
    }
    this.loadLocalProfile();
    this.syncBabyFromServer();
    // 热启动（TabBar 页不会重入 onLoad）时只能从"本次进入参数"取邀请码
    this.collectEnterInviteCode();
    this.tryBindStoredInvite();
    this.refreshInvite();
    this.refreshMembership();
  },

  onUnload() {
    if (this._nameTimer) clearTimeout(this._nameTimer);
  },

  /** 微信原生分享：路径携带专属邀请码（游客也可分享，绑定在登录后完成） */
  onShareAppMessage() {
    const code = this.data.inviteCode;
    return {
      title: '不知道在家陪娃玩什么？送你 7 天玩伴会员，一起解锁适龄玩法',
      path: '/pages/profile/profile' + (code ? '?inviteCode=' + code : '')
    };
  },

  /* ---------- 邀请好友 ---------- */

  refreshInvite() {
    const seq = (this._inviteSeq || 0) + 1;
    this._inviteSeq = seq;

    inviteApi.fetchInviteInfo().then((infoRes) => {
      if (this._inviteSeq !== seq) return;
      if (infoRes && infoRes.ok && infoRes.data) {
        const d = infoRes.data;
        const used = d.monthlyRewardUsed || 0;
        const limit = d.monthlyRewardLimit || 3;
        this.setData({
          inviteCode: d.inviteCode || '',
          inviteLoaded: true,
          inviteTotal: d.totalInvited || 0,
          inviteInProgress: d.inProgressCount || 0,
          inviteCompleted: d.completedCount || 0,
          inviteMonthlyUsed: used,
          inviteMonthlyLimit: limit,
          inviteMonthlyLeft: Math.max(limit - used, 0)
        });
        return;
      }
      // 游客或登录不可用：卡片仍展示，进度区提示登录后可用（不伪装成功）
      const error = (infoRes && infoRes.error) || {};
      if (error.type === 'auth' || error.type === 'auth-unavailable' || error.type === 'disabled') {
        this.setData({ inviteLoaded: false });
      } else {
        this.setData({ inviteLoaded: true });
      }
    });

    inviteApi.fetchInviteProgress().then((progressRes) => {
      if (this._inviteSeq !== seq) return;
      if (!(progressRes && progressRes.ok && progressRes.data)) return;
      const d = progressRes.data;
      const items = (d.items || []).map((item) => ({
        inviteeMasked: item.inviteeMasked,
        validDaysCount: item.validDaysCount || 0,
        requiredDays: d.requiredDays || 3,
        statusText: inviteStatusText(item),
        statusClass: item.status === 'completed' ? 'done' : (item.status === 'expired' ? 'expired' : 'ongoing')
      }));
      const used = d.monthlyRewardUsed || 0;
      const limit = d.monthlyRewardLimit || 3;
      this.setData({
        inviteItems: items,
        inviteMonthlyUsed: used,
        inviteMonthlyLimit: limit,
        inviteMonthlyLeft: Math.max(limit - used, 0),
        inviteLoaded: true
      });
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
   * 暂存邀请码（先到先得）：
   *   - 只接受 4-16 位字母数字，其他一律忽略
   *   - 已成功绑定 / 已确定性失败的码不再处理（防热启动反复触发）
   *   - 已有待绑定邀请码时不覆盖（防后者盖掉前者）
   */
  stageInviteCode(rawCode) {
    const code = String(rawCode || '').trim().toUpperCase();
    if (!/^[0-9A-Z]{4,16}$/.test(code)) return;

    let pending = '';
    let done = '';
    try {
      pending = wx.getStorageSync(INVITE_CODE_KEY) || '';
      done = wx.getStorageSync(INVITE_DONE_KEY) || '';
    } catch (e) {
      return;
    }
    if (code === done) return;
    if (pending) return;
    try {
      wx.setStorageSync(INVITE_CODE_KEY, code);
    } catch (e) {}
  },

  /** 标记邀请码已处理（成功或确定性失败）：清暂存、记已完成码，避免重复绑定 */
  markInviteCodeProcessed(code) {
    try {
      wx.setStorageSync(INVITE_DONE_KEY, code);
      wx.removeStorageSync(INVITE_CODE_KEY);
    } catch (e) {}
  },

  /** 登录成功后绑定分享带入的邀请码（服务端判定新人身份） */
  tryBindStoredInvite() {
    if (this._bindingInvite) return; // 同一次 onShow 不并发重复绑定

    let code = '';
    try {
      code = wx.getStorageSync(INVITE_CODE_KEY) || '';
    } catch (e) {
      return;
    }
    if (!code) return;

    this._bindingInvite = true;
    inviteApi.bindInviteCode(code).then(
      (res) => {
        this._bindingInvite = false;
        if (res && res.ok) {
          this.markInviteCodeProcessed(code);
          wx.showToast({ title: '邀请绑定成功', icon: 'success' });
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
        // 已绑定过（可能是点了自己/朋友的分享）：不打扰，服务端状态为准
        if (error.code === 'ALREADY_BOUND') return;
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

  /** 本地档案（离线可用；不因服务器不可达而丢失） */
  loadLocalProfile() {
    const profile = wx.getStorageSync(PROFILE_KEY);
    if (profile) {
      this.setData({
        babyName: profile.name || '小芽芽',
        babyAge: typeof profile.currentMonths === 'number' ? profile.currentMonths : 7
      });
    }
  },

  /**
   * 服务器档案同步：
   * - 服务器有昵称且本地为空 → 采用服务器值（多端一致）
   * - 本地有昵称、服务器为空 → 上传本地昵称
   * - 双方都有但不一致 → 保留本地（用户刚输入的内容优先），并把本地值推送到服务器
   * - 月龄只存本地：数据模型无该字段，禁止由生日反推
   */
  syncBabyFromServer() {
    const seq = (this._syncSeq || 0) + 1;
    this._syncSeq = seq;
    this.setData({ syncHint: '' });

    babyApi.fetchBaby().then((res) => {
      if (this._syncSeq !== seq) return;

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
      const serverName = baby && baby.nickname ? String(baby.nickname) : '';
      const localName = this.data.babyName && this.data.babyName !== '小芽芽' ? this.data.babyName : '';

      if (!serverName && localName) {
        // 服务器还没有档案：把本地昵称补传
        this.pushNameToServer(localName);
        this.setData({ sortSyncState: 'ok' });
        return;
      }

      if (serverName && !localName) {
        this.setData({ babyName: serverName, sortSyncState: 'ok' });
        this.saveLocalProfile(serverName, this.data.babyAge);
        return;
      }

      if (serverName && localName && serverName !== localName) {
        // 本地刚改过：以本地为准并同步到服务器
        this.pushNameToServer(localName);
        this.setData({ sortSyncState: 'ok' });
        return;
      }

      this.setData({ sortSyncState: 'ok' });
    });
  },

  pushNameToServer(name) {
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
    this.saveLocalProfile(name, this.data.babyAge);

    // 输入过程中防抖，避免每敲一个字都发请求
    if (this._nameTimer) clearTimeout(this._nameTimer);
    this._nameTimer = setTimeout(() => {
      const finalName = this.data.babyName;
      if (!finalName || !String(finalName).trim()) return;
      this.pushNameToServer(String(finalName).trim());
    }, NAME_SYNC_DELAY);
  },

  openAgeModal() {
    this.setData({ showAgeModal: true });
  },

  closeAgeModal() {
    this.setData({ showAgeModal: false });
  },

  selectMonth(e) {
    const month = e.currentTarget.dataset.month;
    this.setData({
      babyAge: month,
      showAgeModal: false
    });
    this.saveLocalProfile(this.data.babyName, month);
    wx.showToast({ title: '月龄已更新', icon: 'success' });
  },

  saveLocalProfile(name, age) {
    wx.setStorageSync(PROFILE_KEY, {
      name: name || '小芽芽',
      currentMonths: age
    });
  },

  saveProfile(name, age) {
    this.saveLocalProfile(name, age);
  },

  copyWeChat() {
    wx.setClipboardData({
      data: 'wanbandaili_helper',
      success: () => {
        wx.showToast({ title: '微信号已复制', icon: 'success' });
      }
    });
  },

  /** 意见反馈：弹窗输入 → 提交服务器（失败如实提示，不假装成功） */
  /** 邀请规则展开/收起（规则只在这处解释一次） */
  toggleInviteRules() {
    this.setData({ inviteRulesOpen: !this.data.inviteRulesOpen });
  },

  openRightsDetail() {
    wx.showModal({
      title: '玩伴权益说明',
      content: '当前为【免费体验版】，可畅玩今日推荐与基础互动宝库。\n\n开通玩伴会员后，会员有效期内可解锁全部会员活动与已上架主题，后续新增的会员活动自动解锁；会员到期后恢复普通权限，已保存的成长足迹与宝宝档案不受影响。',
      showCancel: false,
      confirmText: '知道了',
      confirmColor: '#62AD78'
    });
  },

  /** 会员购买页（第一期仅会员订阅，不提供主题单独购买） */
  openMembership() {
    wx.navigateTo({
      url: '/pages/membership/membership',
      fail: () => {
        wx.showToast({ title: '会员页暂不可用，请稍后重试', icon: 'none' });
      }
    });
  },

  /** 会员状态展示：仅以服务端返回为准，失败时保持"免费体验版" */
  refreshMembership() {
    payApi.fetchMembershipStatus().then((res) => {
      if (!res || !res.ok) return;
      const data = res.data || {};
      const active = data.hasMembership === true;
      this.setData({
        hasMembership: active,
        memberStatusText: active ? '会员剩余 ' + data.remainingDays + ' 天' : '免费体验版'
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

  openPrivacy() {
    if (wx.openPrivacyContract) {
      wx.openPrivacyContract({
        fail: () => {
          wx.showModal({
            title: '用户协议与隐私保护',
            content: '玩伴日历严格保护您与宝宝的隐私信息。您填写的宝宝昵称、月龄及成长手账记录仅用于为您匹配适龄互动玩法，绝不向任何第三方泄露。',
            showCancel: false,
            confirmText: '我知道了',
            confirmColor: '#62AD78'
          });
        }
      });
    } else {
      wx.showModal({
        title: '用户协议与隐私保护',
        content: '玩伴日历严格保护您与宝宝的隐私信息。您填写的宝宝昵称、月龄及成长手账记录仅用于为您匹配适龄互动玩法，绝不向任何第三方泄露。',
        showCancel: false,
        confirmText: '我知道了',
        confirmColor: '#62AD78'
      });
    }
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

  handleReset() {
    wx.showModal({
      title: '确认清空',
      content: '确定要清空所有档案与手账记录并恢复初始状态吗？',
      confirmColor: '#E06D53',
      success: (res) => {
        if (res.confirm) {
          wx.clearStorageSync();
          this.setData({ babyName: '小芽芽', babyAge: 7, sortSyncState: 'idle', syncHint: '' });
          // 本地清空后同步清空云端昵称（保留生日等未填写字段不动）
          babyApi.saveBaby({ nickname: null }).then(() => {});
          wx.showToast({ title: '已恢复初始状态', icon: 'success' });
        }
      }
    });
  },

  preventBubble() {}
});
