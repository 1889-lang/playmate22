const { getAllFootprints, mergeServerFootprints, markFootprintsSynced } = require('../../utils/storage');
const recordsApi = require('../../utils/records-api');
const auth = require('../../utils/auth');
const { resolveCoverUrl } = require('../../utils/activity-cover');

/** 迁移节流：同一台设备 5 分钟内最多扫一次待迁移足迹，避免每次切页都全量比对 */
const UPLOAD_THROTTLE_MS = 5 * 60 * 1000;
let lastUploadAt = 0;
let uploadInFlight = null;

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
   * 同步入口：先把游客期本地足迹迁移到云端（P2），再拉云端记录合并展示。
   *
   * 迁移只在「已登录」且本地有数据时执行，并且：
   *   - 只上传云端没有的记录（legacyId 幂等），失败保留在本地等下次
   *   - 5 分钟节流 + 同一时刻只跑一次，避免重复全量上传
   */
  syncRecordsFromServer() {
    this.migrateLocalFootprints().then(() => {
      this.pullServerRecords();
    });
  },

  /** 游客期本地足迹批量迁移：未登录、本地为空、节流期内都直接跳过 */
  migrateLocalFootprints() {
    if (!auth.getToken()) return Promise.resolve(null);
    if (uploadInFlight) return uploadInFlight;

    const local = getAllFootprints();
    if (!local || local.length === 0) return Promise.resolve(null);
    if (lastUploadAt && Date.now() - lastUploadAt < UPLOAD_THROTTLE_MS) return Promise.resolve(null);

    const user = auth.getUser();
    const ownerKey = user && user.id ? String(user.id) : '';

    uploadInFlight = recordsApi
      .uploadLocalFootprints({
        records: local,
        ownerKey: ownerKey,
        onUploaded: (record) => markFootprintsSynced([record.id], ownerKey)
      })
      .then((res) => {
        lastUploadAt = Date.now();
        return res;
      })
      .catch(() => null)
      .then((res) => {
        uploadInFlight = null;
        return res;
      });

    return uploadInFlight;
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

    this.setData({ recordsSyncState: 'syncing', recordsSyncMessage: '' });

    recordsApi.fetchAllRecords().then((res) => {
      if (this._syncSeq !== seq) return;

      if (res && res.ok && res.data) {
        const merged = mergeServerFootprints(res.data.items);
        // 服务器无记录时 merged 回落到本地数据，不做清空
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
    const allRecords = getAllFootprints();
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
            totalDuration: 0,
            totalCount: 0,
            firstRecordIndex: item.originalIndex,
            // 该活动当天的全部足迹（用于只读多图滑动查看）
            records: []
          };
        }
        actMap[key].totalDuration += (item.durationMinutes || 5);
        actMap[key].totalCount += 1;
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
   * 空状态入口：跳到「今日推荐」。
   * pages/index/index 是 tabBar 页面，必须用 switchTab（navigateTo 会直接失败）。
   */
  goToTodayRecommend() {
    wx.switchTab({ url: '/pages/index/index' });
  }
});
