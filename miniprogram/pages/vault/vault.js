const activityApi = require('../../utils/activity-api');
const themeApi = require('../../utils/theme-api');
const recordsApi = require('../../utils/records-api');
const { commitFootprint } = require('../../utils/footprint-commit');
const { resolveCoverUrl } = require('../../utils/activity-cover');
const { THEMES, THEME_RELATIONS } = require('../../data/themes');

/** 分类展示顺序（与微信端现有五大领域一致） */
const CATEGORY_ORDER = ['大运动', '精细动作', '感官认知', '语言交流', '社会情绪'];

const cleanTitle = (title) => {
  if (!title) return '';
  return title.replace(/[(（][^)）]*[)）]/g, '').trim();
};

/** 从月龄文案中取起始月数，用于排序（如 '13-18个月' → 13） */
const ageSortKey = (label) => {
  const matched = String(label).match(/(\d+)/);
  return matched ? parseInt(matched[1], 10) : 999;
};

Page({
  data: {
    activities: [],
    filteredActivities: [],
    themes: [],
    selectedThemeId: null, // null (无主题选中) | 'theme-sensory-land' | 'theme-parent-interaction' | 'theme-movement-exploration'
    ageFilters: ['全部月龄'],
    categoryFilters: ['全部类别'],
    selectedAge: '全部月龄',
    selectedCategory: '全部类别',

    isModalOpen: false,
    isPolaroidOpen: false,
    currentRecord: null,
    selectedActivity: null,
    // 封面加载态：{ [活动id]: 'ok' | 'error' }
    coverStates: {},
    // 详情加载状态：idle | loading | ok | locked(403) | notfound(404) | error(网络/超时)
    detailState: 'idle',
    detailMessage: '',
    detailCode: '',
    detailActivityId: ''
  },

  onLoad() {
    // 主题数据源状态：'local'（本地兜底）| 'api'（服务器主题 + 服务器活动关联）
    // 服务器数据成功前均为 null，页面行为与旧版完全一致
    this.themeSource = 'local';
    this.serverThemes = null;
    this.serverRelations = null;

    // 【临时诊断日志，验收后删除】
    console.log('[宝库诊断] onLoad 触发, 初始 filteredActivities=' + this.data.filteredActivities.length);

    // 1) 本地已审核活动（仅 approved + isReviewed），同步渲染首屏
    this.applyActivityPool(activityApi.getLocalApprovedActivities(), '本地approved');

    // 2) 上一次成功请求的缓存
    const cached = activityApi.getCachedActivities();
    console.log('[宝库诊断] 缓存读取: ' + (cached
      ? '命中, 条数=' + cached.data.items.length + ', 是否新鲜=' + cached.data.fresh
      : '无缓存'));
    if (cached && cached.ok && cached.data && cached.data.items.length) {
      this.applyActivityPool(cached.data.items, '缓存');
    }

    // 3) 服务器接口：成功才替换；失败保留本地已审核列表
    activityApi.fetchApprovedActivities({ force: true }).then((res) => {
      console.log('[宝库诊断] API响应: ' + (res && res.ok
        ? '成功, 条数=' + res.data.items.length + ', total=' + res.data.total
        : '失败, type=' + (res && res.error && res.error.type) + ', 原因=' + (res && res.error && res.error.message)));
      if (res && res.ok && res.data && res.data.items && res.data.items.length) {
        this.applyActivityPool(res.data.items, 'API');
      }
    });

    // 4) 服务器主题列表 + 每个主题详情（建立主题-活动关联）；任一环节失败保持本地兜底
    this.loadServerThemes();
  },

  onReady() {
    // 【临时诊断日志，验收后删除】渲染完成时刻的数据快照
    console.log('[宝库诊断] onReady 已渲染: activities=' + this.data.activities.length
      + ', filteredActivities=' + this.data.filteredActivities.length
      + ', themes=' + this.data.themes.length);
  },

  /**
   * 用给定已审核活动列表重置宝库数据，并按真实数据重建筛选器
   */
  applyActivityPool(rawList, source) {
    const list = (rawList || []).map(item => {
      // 兜底再解析一次：本地兜底列表 / 老缓存里的 coverImage 可能为空，
      // 这里统一走 activity-cover 的确定映射，保证「活动库」里不会出现无图卡片
      const coverImage = resolveCoverUrl(item);
      return {
        ...item,
        coverImage,
        hasCover: !!coverImage,
        cleanTitle: item.cleanTitle || cleanTitle(item.title),
        friendlyIntro: item.friendlyIntro || item.subtitle || item.description || ''
      };
    });

    const ageFilters = this.buildAgeFilters(list);
    const categoryFilters = this.buildCategoryFilters(list);

    // 原选中项若已不在新选项内，回落到"全部"
    const selectedAge = ageFilters.indexOf(this.data.selectedAge) >= 0
      ? this.data.selectedAge
      : '全部月龄';
    const selectedCategory = categoryFilters.indexOf(this.data.selectedCategory) >= 0
      ? this.data.selectedCategory
      : '全部类别';
    const selectedThemeId = this.data.selectedThemeId;

    const themes = this.computeThemes(list);
    const filteredActivities = this.computeFiltered(list, selectedThemeId, selectedAge, selectedCategory);

    // 【临时诊断日志，验收后删除】
    console.log('[宝库诊断] applyActivityPool 来源=' + (source || '未标注')
      + ', 活动池=' + list.length
      + ', 过滤后=' + filteredActivities.length
      + ', 主题计数=' + themes.map(t => t.approvedCount).join('/')
      + ', 选中主题=' + selectedThemeId
      + ', 选中月龄=' + selectedAge
      + ', 选中分类=' + selectedCategory);

    this.setData({
      activities: list,
      themes: themes,
      ageFilters,
      categoryFilters,
      selectedAge,
      selectedCategory,
      // 列表与活动池同一帧原子写入，不依赖 setData 回调时序，
      // 避免"数据已就绪但列表区域为空"的渲染不同步问题
      filteredActivities
    });
  },

  /** 月龄选项来自真实数据的 ageRange 去重，按起始月数升序 */
  buildAgeFilters(list) {
    const values = [];
    list.forEach(item => {
      const age = item && item.ageRange;
      if (age && values.indexOf(age) < 0) values.push(age);
    });
    values.sort((a, b) => ageSortKey(a) - ageSortKey(b));
    return ['全部月龄'].concat(values);
  },

  /** 分类选项来自真实数据的 category 去重，优先按五大领域固定顺序 */
  buildCategoryFilters(list) {
    const values = [];
    list.forEach(item => {
      const cat = item && item.category;
      if (cat && values.indexOf(cat) < 0) values.push(cat);
    });

    const ordered = CATEGORY_ORDER.filter(cat => values.indexOf(cat) >= 0);
    values
      .filter(cat => CATEGORY_ORDER.indexOf(cat) < 0)
      .sort()
      .forEach(cat => ordered.push(cat));

    return ['全部类别'].concat(ordered);
  },

  /** 当前生效的主题数据源：API 成功后用服务器主题，否则本地兜底 */
  getActiveThemes() {
    return this.themeSource === 'api' && this.serverThemes ? this.serverThemes : THEMES;
  },

  /** 当前生效的主题-活动关联：API 成功后用服务器关联（来自主题详情），否则本地 THEME_RELATIONS */
  getActiveRelations() {
    return this.themeSource === 'api' && this.serverRelations ? this.serverRelations : THEME_RELATIONS;
  },

  /**
   * 拉取服务器主题列表与各主题详情，成功后整体切换数据源；任一环节失败保持本地兜底。
   * 服务器字段（isPaid/price/unlocked 等）原样保留，绝不与本地主题数据混写覆盖。
   */
  loadServerThemes() {
    themeApi.fetchThemes().then((res) => {
      if (!res || !res.ok || !res.data || !res.data.items || !res.data.items.length) {
        // 【临时诊断日志，验收后删除】
        console.log('[宝库诊断] 主题API不可用, 继续使用本地主题: ' + (res && res.error ? res.error.type + '/' + res.error.message : '未知'));
        return;
      }
      const items = res.data.items;
      // 【临时诊断日志，验收后删除】
      console.log('[宝库诊断] 主题API成功, 主题数=' + items.length);

      Promise.all(items.map(item => themeApi.fetchThemeDetail(item.id))).then((details) => {
        const relations = [];
        let allOk = true;
        details.forEach((d, index) => {
          if (!d || !d.ok || !d.data || !d.data.theme) {
            allOk = false;
            return;
          }
          // 主题详情的活动预览已按 sortOrder 升序返回；保留 ID 与 sortOrder 建立关联
          d.data.activities.forEach(act => {
            relations.push({
              themeId: d.data.theme.id,
              activityId: act.id,
              sortOrder: act.sortOrder,
              roleTag: act.roleTag
            });
          });
        });

        if (!allOk) {
          // 【临时诊断日志，验收后删除】
          console.log('[宝库诊断] 主题详情获取失败, 继续使用本地主题关联');
          return;
        }

        // 全部详情成功才整体切换：服务器主题 + 服务器活动关联
        this.themeSource = 'api';
        this.serverThemes = items;
        this.serverRelations = relations;
        // 主题计数与筛选列表基于新数据源重算；selectedThemeId 等筛选状态原样保留
        this.setData({ themes: this.computeThemes(this.data.activities) });
        this.applyFilter();
        // 【临时诊断日志，验收后删除】
        console.log('[宝库诊断] 主题数据源已切换为API, 关联数=' + relations.length);
      });
    });
  },

  /** 主题数量基于当前实际已审核活动计算（数据源可为服务器主题或本地兜底） */
  computeThemes(list) {
    // 服务器响应不含 status 字段（均为已发布主题）；本地数据带 status 需过滤
    return (this.getActiveThemes() || [])
      .filter(t => t.status === undefined || t.status === 'published')
      .sort((a, b) => a.sortOrder - b.sortOrder)
      .map(theme => {
        const relations = (this.getActiveRelations() || []).filter(r => r.themeId === theme.id);
        const approvedCount = relations.reduce((acc, rel) => {
          const act = list.find(a => String(a.id) === String(rel.activityId));
          if (act && act.isReviewed === true && act.reviewStatus === 'approved') {
            return acc + 1;
          }
          return acc;
        }, 0);

        // 权益状态文案：免费主题不显示；付费主题按服务器 unlocked 显示已解锁/付费
        let entitlementLabel = '';
        if (theme.isPaid === true) {
          entitlementLabel = theme.unlocked === true ? '已解锁' : '付费';
        } else if (theme.isPaid === false) {
          entitlementLabel = '';
        }

        return {
          ...theme,
          approvedCount,
          entitlementLabel
        };
      });
  },

  onShow() {
    // 【临时诊断日志，验收后删除】
    console.log('[宝库诊断] onShow 触发: activities=' + this.data.activities.length
      + ', filteredActivities=' + this.data.filteredActivities.length);
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      this.getTabBar().setData({ selected: 1 });
    }
  },

  // 点选或取消主题选择（不影响已有的 selectedAge 与 selectedCategory 筛选状态）
  onSelectTheme(e) {
    const id = e.currentTarget.dataset.id;
    // setData 会同步更新 this.data，随后同步重算列表，不依赖 setData 回调时序
    if (this.data.selectedThemeId === id) {
      this.setData({ selectedThemeId: null });
    } else {
      this.setData({ selectedThemeId: id });
    }
    this.applyFilter();
  },

  clearThemeSelection() {
    this.setData({ selectedThemeId: null });
    this.applyFilter();
  },

  onSelectAge(e) {
    const age = e.currentTarget.dataset.age;
    this.setData({ selectedAge: age });
    this.applyFilter();
  },

  onSelectCategory(e) {
    const cat = e.currentTarget.dataset.category;
    this.setData({ selectedCategory: cat });
    this.applyFilter();
  },

  /**
   * 纯计算：按当前筛选状态从活动池得到最终展示列表，不触碰 setData。
   * 严格按公式取交集：最终列表 = 审核通过活动 ∩ 主题关联活动(若有) ∩ 月龄条件 ∩ 领域条件
   */
  computeFiltered(activities, selectedThemeId, selectedAge, selectedCategory) {
    let pool = activities || [];

    // 1. 若选中具体主题，先交集该主题关联且严格通过审核的活动
    if (selectedThemeId) {
      const relations = (this.getActiveRelations() || []).filter(r => r.themeId === selectedThemeId);
      const relMap = new Map();
      relations.forEach(r => relMap.set(String(r.activityId), r));

      pool = pool.filter(item => {
        if (!relMap.has(String(item.id))) return false;
        // 严格活动审核防线：必须 isReviewed === true 且 reviewStatus === 'approved'
        return item.isReviewed === true && item.reviewStatus === 'approved';
      });

      // 保持主题定义好的展示顺序
      pool.sort((a, b) => {
        const orderA = relMap.get(String(a.id))?.sortOrder || 99;
        const orderB = relMap.get(String(b.id))?.sortOrder || 99;
        return orderA - orderB;
      });
    }

    // 2. 组合原有月龄筛选条件（保持 selectedAge 状态）
    if (selectedAge !== '全部月龄') {
      pool = pool.filter(item => item.ageRange === selectedAge || (item.age && item.age.includes(selectedAge)));
    }

    // 3. 组合原有五大领域分类筛选条件（保持 selectedCategory 状态）
    if (selectedCategory !== '全部类别') {
      pool = pool.filter(item => item.category === selectedCategory);
    }

    return pool;
  },

  /** 用户点击筛选项后重算列表 */
  applyFilter() {
    const { activities, selectedThemeId, selectedAge, selectedCategory } = this.data;
    const filteredActivities = this.computeFiltered(activities, selectedThemeId, selectedAge, selectedCategory);
    // 【临时诊断日志，验收后删除】
    console.log('[宝库诊断] applyFilter: 活动池=' + activities.length
      + ', 主题=' + selectedThemeId
      + ', 月龄=' + selectedAge
      + ', 分类=' + selectedCategory
      + ' → 结果=' + filteredActivities.length);
    this.setData({ filteredActivities });
  },

  /** 空状态下的一键清除全部筛选（主题 + 月龄 + 分类） */
  handleClearFilters() {
    this.setData({
      selectedThemeId: null,
      selectedAge: '全部月龄',
      selectedCategory: '全部类别'
    });
    this.applyFilter();
  },

  /**
   * 详情加载期间的最小元信息（标题/类别/封面）。
   * 只用于 loading / 403 / 404 / error 状态的弹窗标题栏，
   * 绝不携带 steps 等完整内容字段，避免本地数据泄漏被锁定的详情。
   */
  buildActivityBrief(id) {
    const found = (this.data.activities || []).find(item => String(item.id) === String(id)) || {};
    return {
      id: String(id),
      title: found.cleanTitle || found.title || '',
      category: found.category || '',
      coverImage: found.coverImage || ''
    };
  },

  /**
   * 打开活动详情：先进入 loading，再请求服务器完整详情。
   * - 200 → 服务器内容优先
   * - 403 → 只显示付费提示，保留活动 ID，不展示本地完整内容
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
          this.setData({
            detailState: 'ok',
            detailCode: 'OFFLINE_LOCAL',
            detailMessage: '当前展示离线内容，在线解锁状态以服务器为准',
            selectedActivity: activityApi.mergeActivityDetail(local)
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

  handleClosePolaroid(e) {
    const detail = (e && e.detail) || {};
    const record = this.data.currentRecord;

    // 防重复：遮罩与按钮可能先后各触发一次 close
    this.setData({
      isPolaroidOpen: false,
      currentRecord: null
    });
    if (!record) return;

    // 与首页保持一致：本地成功 / 云端成功 / 云端失败三种结果各自播报
    const finalRecord = {
      ...record,
      coverImage: detail.customPhoto || record.coverImage,
      mood: detail.mood || record.mood || '😍 开心'
    };
    commitFootprint(finalRecord);
  },

  /** 封面加载完成：褪掉骨架占位 */
  handleCoverLoad(e) {
    const id = (e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.id) || '';
    if (!id) return;
    const states = Object.assign({}, this.data.coverStates);
    if (states[id] === 'ok') return;
    states[id] = 'ok';
    this.setData({ coverStates: states });
  },

  /** 封面加载失败：中性占位兜底，不清空 src 以免重复请求 */
  handleCoverError(e) {
    const id = (e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.id) || '';
    if (!id) return;
    const states = Object.assign({}, this.data.coverStates);
    if (states[id] === 'error') return;
    states[id] = 'error';
    this.setData({ coverStates: states });
  },

  handleCompletePlay(e) {
    const act = (e && e.detail && e.detail.activity) || this.data.selectedActivity;
    if (!act) {
      this.handleCloseModal();
      return;
    }
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');

    const record = {
      id: 'footprint_' + Date.now(),
      date: `${y}-${m}-${day}`,
      activityId: act.id || '',
      activityTitle: act.cleanTitle || act.title,
      coverImage: act.coverImage,
      durationMinutes: 1,
      totalCount: 1,
      timestamp: Date.now(),
      // 服务端签发的参与凭证：一条凭证只能用一次
      sessionId: this._activitySessionId || ''
    };
    this._activitySessionId = null;

    this.setData({
      isModalOpen: false,
      isPolaroidOpen: true,
      currentRecord: record,
      detailState: 'idle'
    });
  }
});
