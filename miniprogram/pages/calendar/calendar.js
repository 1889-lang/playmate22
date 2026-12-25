const { getAllFootprints, getFootprintsForScope, mergeServerFootprints, markFootprintsSynced } = require('../../utils/storage');
const recordsApi = require('../../utils/records-api');
const auth = require('../../utils/auth');
const accountScope = require('../../utils/account-scope');
const { resolveCoverUrl } = require('../../utils/activity-cover');

/** 补传节流：同一账号 5 分钟内最多扫一次待补传足迹，避免每次切页都全量比对 */
const UPLOAD_THROTTLE_MS = 5 * 60 * 1000;
/** 按账号分区记录节流与在途请求：换账号后互不阻塞、互不复用 */
const lastUploadAtByScope = {};
const uploadInFlightByScope = {};

const cleanTitle = (title) => {
  if (!title) return '';
  return title.replace(/[(（][^)）]*[)）]/g, '').trim();
};

function getLocalDateString(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

Page({
  data: {
    weekOffset: 0,
    currentMonthLabel: '',
    weekDays: [],
    selectedDate: null,
    allRecords: [],
    groupedRecords: [],
    isPolaroidOpen: false, // 严格默认关闭
    polaroidIndex: 0,
    // 查看模式：当前活动分组的全部照片（多图滑动）
    polaroidRecords: [],
    // 云端同步状态：idle(游客/未同步) | syncing | ok | error
    recordsSyncState: 'idle',
    recordsSyncMessage: ''
  },

  onShow() {
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      this.getTabBar().setData({ selected: 2 });
    }
    // 不再强制关闭拍立得：wx.chooseMedia 等原生面板会让页面 onHide→onShow，
    // 旧逻辑在这里重置 isPolaroidOpen 会把刚打开的弹层直接关掉。
    // 先用本地缓存渲染，再异步拉服务器记录合并
    this.refreshCalendarAndRecords();
    this.syncRecordsFromServer();
  },

  /**
   * 同步入口：先把归属本账号的本地足迹补传到云端，再拉云端记录合并展示。
   *
   * 上传只在「已登录」且本地有数据时执行，并且：
   *   - 只上传 ownerKey 明确等于当前账号的记录（游客记录 / 归属未知的旧记录一律不上传）
   *   - 只上传云端没有的记录（legacyId 幂等），失败保留在本地等下次
   *   - 5 分钟节流 + 同一时刻只跑一次，避免重复全量上传
   */
  syncRecordsFromServer() {
    // 本期规则：成长足迹本地优先，不主动上传服务器。
    // 不再于 onShow 自动补传本地足迹到云端（那是未授权上传）；
    // 服务端历史记录也不再自动拉取合并，避免与本地真实足迹互相覆盖。
    // 本地缓存即用户当前设备的真实记录，照常展示即可。
    return Promise.resolve(null);
  },

  /** 本地足迹补传：未登录、本地为空、节流期内都直接跳过 */
  migrateLocalFootprints() {
    const session = auth.getSession();
    if (!session || !session.loggedIn) return Promise.resolve(null);

    const scope = accountScope.getScope();
    if (uploadInFlightByScope[scope]) return uploadInFlightByScope[scope];

    const local = getAllFootprints();
    if (!local || local.length === 0) return Promise.resolve(null);
    const lastAt = lastUploadAtByScope[scope] || 0;
    if (lastAt && Date.now() - lastAt < UPLOAD_THROTTLE_MS) return Promise.resolve(null);

    uploadInFlightByScope[scope] = recordsApi
      .uploadLocalFootprints({
        records: local,
        scope: scope,
        onUploaded: (record) => markFootprintsSynced([record.id], scope)
      })
      .then((res) => {
        lastUploadAtByScope[scope] = Date.now();
        return res;
      })
      .catch(() => null)
      .then((res) => {
        uploadInFlightByScope[scope] = null;
        return res;
      });

    return uploadInFlightByScope[scope];
  },

  /**
   * 拉取云端记录并与本地缓存合并。
   * - 游客 / 登录不可用：保持本地记录，不做打扰（状态回到 idle）
   * - 成功：合并写回本地缓存后重绘
   * - 失败：保留本地记录，状态置 error 并提供手动重试，绝不假装同步成功
   */
  pullServerRecords() {
    const seq = (this._syncSeq || 0) + 1;
    this._syncSeq = seq;
    const requestScope = accountScope.getScope();

    this.setData({ recordsSyncState: 'syncing', recordsSyncMessage: '' });

    recordsApi.fetchAllRecords().then((res) => {
      if (this._syncSeq !== seq) return;
      // 响应回来时账号已变（A→B / A→游客）：结果属于上一个账号，丢弃，绝不合并进当前账号
      if (!accountScope.isSameOwner(requestScope, accountScope.getScope())) {
        this.setData({ recordsSyncState: 'idle', recordsSyncMessage: '' });
        return;
      }

      if (res && res.ok && res.data) {
        // 落库分区：请求期间由游客完成登录时，数据属于刚登录的账号；
        // 其余情况与发起时一致，按发起时的分区落库
        const currentScope = accountScope.getScope();
        const writeScope = accountScope.isUserScope(currentScope) ? currentScope : requestScope;
        mergeServerFootprints(res.data.items, writeScope);
        // 服务器无记录时回落到本地数据，不做清空
        this.setData({ recordsSyncState: 'ok', recordsSyncMessage: '' });
        this.refreshCalendarAndRecords();
        return;
      }

      const error = (res && res.error) || {};
      if (error.type === 'auth' || error.type === 'auth-unavailable' || error.type === 'disabled') {
        // 游客或登录服务暂不可用：本地记录照常可用，不显示错误
        this.setData({ recordsSyncState: 'idle', recordsSyncMessage: '' });
        return;
      }

      this.setData({
        recordsSyncState: 'error',
        recordsSyncMessage: error.message || '云端记录同步失败'
      });
      this.refreshCalendarAndRecords();
    });
  },

  retrySyncRecords() {
    this.syncRecordsFromServer();
  },

  refreshCalendarAndRecords() {
    // 只展示本分区的记录（明确属于当前账号，或归属未知的旧记录）；
    // 明确属于其他账号的记录留在本地，但不展示、不上传、不删除
    const allRecords = getFootprintsForScope();
    const todayStr = getLocalDateString();
    const now = new Date();
    const dayOfWeek = now.getDay();
    const sunday = new Date(now);
    sunday.setDate(now.getDate() - dayOfWeek + this.data.weekOffset * 7);

    const monthLabel = `${sunday.getFullYear()}年${sunday.getMonth() + 1}月`;
    const dayNames = ['日', '一', '二', '三', '四', '五', '六'];

    const weekDays = Array.from({ length: 7 }, (_, i) => {
      const d = new Date(sunday);
      d.setDate(sunday.getDate() + i);
      const dateStr = getLocalDateString(d);
      return {
        dayName: dayNames[i],
        dateNum: d.getDate(),
        dateStr,
        hasCheckedIn: allRecords.some(r => r.date === dateStr),
        isToday: dateStr === todayStr
      };
    });

    const activeDate = this.data.selectedDate;
    const filtered = activeDate 
      ? allRecords.filter(r => r.date === activeDate)
      : allRecords;

    const dateMap = {};
    filtered.forEach((rec, idx) => {
      const d = rec.date;
      if (!dateMap[d]) dateMap[d] = [];
      dateMap[d].push({ ...rec, originalIndex: idx });
    });

    const sortedDates = Object.keys(dateMap).sort((a, b) => b.localeCompare(a));
    const groupedRecords = sortedDates.map(dateStr => {
      const items = dateMap[dateStr];
      const actMap = {};

      items.forEach(item => {
        const key = item.activityTitle;
        if (!actMap[key]) {
          actMap[key] = {
            activityId: key,
            cleanTitle: cleanTitle(key),
            // 老记录可能没存封面（活动本身没有 coverImage），这里按同一套映射补一次；
            // 已有封面的记录（含用户实拍照片）原样保留，绝不覆盖
            coverImage: item.coverImage || resolveCoverUrl({
              id: item.activityId || '',
              title: item.activityTitle || ''
            }),
            totalCount: 0,
            firstRecordIndex: item.originalIndex,
            // 该活动当天的全部足迹（用于只读多图滑动查看）
            records: []
          };
        }
        // 逐条补封面，供查看模式的多图轮播使用（不改动原记录）
        actMap[key].records.push(
          item.coverImage
            ? item
            : Object.assign({}, item, {
              coverImage: resolveCoverUrl({
                id: item.activityId || '',
                title: item.activityTitle || ''
              })
            })
        );
      });

      // 次数直接来自真实记录条数，不依赖任何时长字段
      Object.keys(actMap).forEach((key) => {
        actMap[key].totalCount = actMap[key].records.length;
      });

      const parts = dateStr.split('-');
      const dateHeader = dateStr === todayStr ? `今天 · ${parseInt(parts[1])}月${parseInt(parts[2])}日` : `${parseInt(parts[1])}月${parseInt(parts[2])}日`;

      return {
        dateStr,
        dateHeader,
        activities: Object.values(actMap)
      };
    });

    this.setData({
      allRecords,
      currentMonthLabel: monthLabel,
      weekDays,
      groupedRecords
    });
  },

  handleSelectDate(e) {
    const date = e.currentTarget.dataset.date;
    const nextDate = this.data.selectedDate === date ? null : date;
    this.setData({ selectedDate: nextDate }, () => {
      this.refreshCalendarAndRecords();
    });
  },

  handlePrevWeek() {
    this.setData({ weekOffset: this.data.weekOffset - 1 }, () => {
      this.refreshCalendarAndRecords();
    });
  },

  handleNextWeek() {
    this.setData({ weekOffset: this.data.weekOffset + 1 }, () => {
      this.refreshCalendarAndRecords();
    });
  },

  handleResetWeek() {
    this.setData({ weekOffset: 0 }, () => {
      this.refreshCalendarAndRecords();
    });
  },

  /**
   * 打开历史足迹：只读查看，不进入编辑
   * data-gi / data-ai 定位到「某天 · 某活动」分组，取该分组全部照片
   */
  openPolaroidModal(e) {
    const ds = (e && e.currentTarget && e.currentTarget.dataset) || {};
    const gi = Number(ds.gi);
    const ai = Number(ds.ai);
    const groups = this.data.groupedRecords || [];
    const group = groups[gi];
    const activity = group && group.activities ? group.activities[ai] : null;
    const records = (activity && activity.records && activity.records.length > 0)
      ? activity.records
      : (this.data.allRecords || []);

    this.setData({
      polaroidRecords: records,
      polaroidIndex: 0,
      isPolaroidOpen: true
    });
  },

  /** 查看模式关闭：只读，不产生任何写入 */
  closePolaroidModal() {
    this.setData({ isPolaroidOpen: false, polaroidRecords: [] });
  },

  /**
   * 成长足迹 → 成长小报（P1）。
   * 卡片是「某天 · 某活动」的聚合分组，这里取该分组第一条真实足迹的 id，
   * 小报页自行按当前分区读取记录，不在此序列化整组数据、不新增依赖。
   * WXML 用 catchtap 阻断冒泡，点它不会触发卡片原有的 openPolaroidModal。
   */
  openReport(e) {
    const ds = (e && e.currentTarget && e.currentTarget.dataset) || {};
    const gi = Number(ds.gi);
    const ai = Number(ds.ai);
    const groups = this.data.groupedRecords || [];
    const group = groups[gi];
    const activity = group && group.activities ? group.activities[ai] : null;
    const records = (activity && activity.records) || [];
    const primary = records[0];
    if (!primary || !primary.id) {
      wx.showToast({ title: '这条足迹暂时做不了小报', icon: 'none' });
      return;
    }
    wx.navigateTo({
      url: '/pages/report/report?fid=' + encodeURIComponent(String(primary.id))
    });
  },

  /**
   * 空状态入口：跳到「今日推荐」。
   * pages/index/index 是 tabBar 页面，必须用 switchTab（navigateTo 会直接失败）。
   */
  goToTodayRecommend() {
    wx.switchTab({ url: '/pages/index/index' });
  }
});
