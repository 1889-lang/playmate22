const activityApi = require('../../utils/activity-api');
const recordsApi = require('../../utils/records-api');
const { commitFootprint } = require('../../utils/footprint-commit');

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
    // 封面加载态：{ [活动id]: 'ok' | 'error' }，用于显示占位骨架 / 失败兜底
    coverStates: {},
    // 详情加载状态：idle | loading | ok | locked(403) | notfound(404) | error(网络/超时)
    detailState: 'idle',
    detailMessage: '',
    detailCode: '',
    detailActivityId: ''
  },

  onShow() {
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      this.getTabBar().setData({ selected: 0 });
    }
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
  },

  initHomeData() {
    const profile = wx.getStorageSync('baby_profile') || null;
    this.setData({ profile });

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
    });
  },

  /**
   * 用给定列表重置首页推荐位
   * 保持原有推荐优先级：act-20 → act-05 → 第一条
   */
  applyActivityList(rawList) {
    const list = (rawList || []).map((act) => {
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

    const currentActivity = list.find(a => a.id === 'act-20')
      || list.find(a => a.id === 'act-05')
      || list[0]
      || null;
    const backupActivities = list.filter(a => a.id !== (currentActivity && currentActivity.id)).slice(0, 3);

    this.setData({
      currentActivity,
      backupActivities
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

  handleSelectActivity(e) {
    this.loadActivityDetail(e.currentTarget.dataset.id);
  },

  handleStartPlay(e) {
    const activityId = e.currentTarget.dataset.id;
    // P1：进入活动即向服务端申请参与凭证，打卡时带上才能被判定为「有效游戏使用」
    this.requestActivitySession(activityId);
    this.loadActivityDetail(activityId);
  },

  /** 申请活动参与凭证：失败不影响陪玩，只是这条打卡不会被计入邀请进度 */
  requestActivitySession(activityId) {
    if (!activityId) return;
    this._activitySessionId = null;
    recordsApi.createActivitySession(activityId).then((res) => {
      if (res && res.ok && res.data) {
        this._activitySessionId = res.data.sessionId;
      }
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

  // 点击结束陪伴 -> 直接呼出截图2的拍立得打卡页
  handleCompletePlay(e) {
    const act = (e.detail && e.detail.activity) || this.data.selectedActivity || this.data.currentActivity;
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');

    const record = {
      id: 'footprint_' + Date.now(),
      date: `${y}-${m}-${day}`,
      activityId: act.id || '',
      activityTitle: act.title,
      coverImage: act.coverImage,
      durationMinutes: 1,
      totalCount: 1,
      timestamp: Date.now(),
      // 服务端签发的参与凭证：一条凭证只能用一次
      sessionId: this._activitySessionId || ''
    };
    this._activitySessionId = null;

    this.setData({
      selectedActivity: act,
      currentRecord: record,
      isModalOpen: false,
      isPolaroidOpen: true,
      detailState: 'idle'
    });
  },

  handleClosePolaroid(e) {
    const detail = e.detail || {};
    const record = this.data.currentRecord;

    // 防重复：遮罩点击与按钮点击可能先后各触发一次，这里只落库一次
    if (!record) {
      this.setData({ isPolaroidOpen: false });
      return;
    }

    const finalRecord = {
      ...record,
      coverImage: detail.customPhoto || record.coverImage,
      mood: detail.mood || '😍 开心'
    };

    // 先清空当前记录再关闭，随后任何重复的 close 都不会二次落库
    this.setData({ isPolaroidOpen: false, currentRecord: null });

    // 本地成功 / 云端成功 / 云端失败三种结果由 commitFootprint 各自播报，
    // 不再出现「保存成功」与「云端保存失败」同时打脸的情况
    commitFootprint(finalRecord);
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
