/* 玩伴日历官网交互脚本
 * 说明：手机模拟器内的界面与数据均为「示例演示」，
 * 活动信息取自项目内已审核通过的 6–8 个月真实活动，
 * 不构成可参与活动的承诺，也不含任何虚构运营数据。
 */

(function () {
  'use strict';

  // 已审核通过的 6–8 个月活动（来源：miniprogram/data/activities.js，reviewStatus=approved）
  var ACTIVITIES = {
    'act-01': {
      emoji: '📄',
      badge: '6–8 个月 · 感官认知',
      title: '彩色纸条沙沙响',
      subtitle: '锻炼听觉定位与双手抓握能力',
      age: '6–8 个月',
      desc: '用无毒薄纸剪成宽约 5 厘米的纸条，固定在宝宝视线略上方够不着的位置，轻轻摇动发出沙沙声，引导宝宝寻找声源并伸手抓握。',
      material: '食品级无毒无尘薄纸、透明胶带',
      benefit: '听觉定位与手眼协调'
    },
    'act-05': {
      emoji: '🧣',
      badge: '6–8 个月 · 感官认知',
      title: '寻找躲猫猫',
      subtitle: '培养客体永久性概念',
      age: '6–8 个月',
      desc: '用纱巾轻轻盖住宝宝喜欢的玩具，留出一小部分，鼓励宝宝自己伸手掀开纱巾找到玩具。',
      material: '一块轻薄的纱巾或小毛巾',
      benefit: '客体永久性与主动探索'
    },
    'act-12': {
      emoji: '🎀',
      badge: '6–8 个月 · 精细动作',
      title: '彩色手绢抽抽乐',
      subtitle: '锻炼手指捏取与持续动作',
      age: '6–8 个月',
      desc: '将几条彩色方巾塞入纸巾盒留出小截，引导宝宝用手指捏住布条往外拉，拉出时一起欢呼。',
      material: '纸巾抽盒、数条彩色轻薄小方巾',
      benefit: '手指捏取与专注力'
    },
    'act-07': {
      emoji: '🥁',
      badge: '6–8 个月 · 大运动',
      title: '拍拍鼓与节奏律动',
      subtitle: '体验因果关系与手部击打',
      age: '6–8 个月',
      desc: '将塑料盆倒扣在面前，家长示范敲击，再握住宝宝的小手在盆上拍打，感受震动和声音。',
      material: '倒扣的塑料小盆、木质小汤勺',
      benefit: '因果关系理解与手部控制'
    }
  };

  var ACTIVITY_ORDER = ['act-01', 'act-05', 'act-12', 'act-07'];

  // ---------------- 手机模拟器 ----------------
  var currentPhoneTab = 'today';
  var polaroidCompleted = false;
  var selectedMood = '😍 开心';
  var MOODS = ['😍 开心', '🧐 专注', '😴 困啦'];

  function renderPhoneScreen() {
    var container = document.getElementById('phoneScreen');
    if (!container) return;

    ['today', 'library', 'footprints', 'profile'].forEach(function (tab) {
      var btn = document.getElementById('tab-btn-' + tab);
      if (!btn) return;
      if (tab === currentPhoneTab) btn.classList.add('active');
      else btn.classList.remove('active');
    });

    var html = '';
    if (currentPhoneTab === 'today') html = renderToday();
    else if (currentPhoneTab === 'library') html = renderLibrary();
    else if (currentPhoneTab === 'footprints') html = renderFootprints();
    else if (currentPhoneTab === 'profile') html = renderProfile();
    container.innerHTML = html;
  }

  function renderToday() {
    var act = ACTIVITIES['act-01'];
    var captureHtml = !polaroidCompleted
      ? '<button type="button" class="ps-btn" onclick="triggerPolaroid()">✨ 陪玩好了，记录这一刻（示例）</button>'
      : '<div class="polaroid">' +
          '<div class="polaroid-photo"><span class="emoji">🥰</span><small>' + act.title + ' · 示例足迹</small></div>' +
          '<div class="mood-row">' + MOODS.map(function (m) {
            return '<button type="button" class="mood-btn' + (selectedMood === m ? ' active' : '') + '" onclick="changeMood(\'' + m + '\')">' + m + '</button>';
          }).join('') + '</div>' +
          '<p class="polaroid-note">' + selectedMood + ' · 示例数据</p>' +
        '</div>';

    return '<div class="ps">' +
      '<div class="ps-row"><div><p class="ps-date">示例界面 · 今日适龄推荐</p><h4>彩色纸条沙沙响</h4></div><span class="ps-badge">6–8 个月</span></div>' +
      '<div class="ps-card">' +
        '<div class="ps-hero-img"><span class="emoji">' + act.emoji + '</span><span class="tag">感官认知 · 听觉定位</span></div>' +
        '<p class="ps-title">' + act.title + '</p>' +
        '<p class="ps-desc">' + act.desc + '</p>' +
        '<div class="ps-material"><b>准备物品：</b><span>' + act.material + '</span></div>' +
        captureHtml +
      '</div>' +
      '<p class="ps-demo-label">以上为示例演示，非真实用户数据</p>' +
    '</div>';
  }

  function renderLibrary() {
    var list = ACTIVITY_ORDER.map(function (id, i) {
      var a = ACTIVITIES[id];
      var colors = ['var(--sage-soft)', 'var(--terracotta-soft)', 'var(--cream-deep)', 'var(--sage-soft)'];
      return '<div class="ps-list-item">' +
        '<div class="ps-list-icon" style="background:' + colors[i % colors.length] + '">' + a.emoji + '</div>' +
        '<div class="ps-list-body"><div class="ps-list-title"><strong>' + a.title + '</strong><span>' + a.age + '</span></div><p>' + a.subtitle + '</p></div>' +
      '</div>';
    }).join('');

    return '<div class="ps">' +
      '<div class="ps-row"><div><h4>分龄活动宝库</h4></div></div>' +
      '<div class="ps-filter-row">' +
        '<span class="ps-filter">全部月龄</span><span class="ps-filter active">6–8 个月</span>' +
        '<span class="ps-filter">9–12 个月</span><span class="ps-filter">13–24 个月</span>' +
      '</div>' +
      '<div class="ps">' + list + '</div>' +
      '<div class="ps-notice">当前已审核通过并展示的为 6–8 个月活动，全部免费开放；其他月龄活动待审核通过后开放。</div>' +
      '<p class="ps-demo-label">以上为示例演示</p>' +
    '</div>';
  }

  function renderFootprints() {
    function card(emoji, title, bg, note) {
      return '<div class="ps-grid-card"><div class="ps-grid-photo" style="background:' + bg + '">' + emoji + '</div>' +
        '<strong>' + title + '</strong><small>' + note + '</small></div>';
    }
    return '<div class="ps">' +
      '<div class="ps-row"><div><h4>拍立得成长足迹</h4><p class="ps-date">示例演示 · 非真实用户数据</p></div><span aria-hidden="true">🎞️</span></div>' +
      '<div class="ps-grid">' +
        card('📄', '彩色纸条沙沙响', 'var(--sage-soft)', '😍 开心 · 示例') +
        card('🥁', '拍拍鼓与节奏律动', 'var(--terracotta-soft)', '🧐 专注 · 示例') +
        card('🧣', '寻找躲猫猫', 'var(--cream-deep)', '🥰 惊喜 · 示例') +
        card('🎀', '彩色手绢抽抽乐', 'var(--sage-soft)', '😍 开心 · 示例') +
      '</div>' +
      '<div class="ps-notice">游客的足迹保存在当前设备本地；登录本身不会自动上传完整成长足迹。</div>' +
    '</div>';
  }

  function renderProfile() {
    return '<div class="ps">' +
      '<div class="ps-profile-card">' +
        '<div class="ps-profile-top">' +
          '<div class="ps-profile-avatar" aria-hidden="true">👶</div>' +
          '<div class="ps-profile-info"><strong>宝宝档案（示例）</strong><small>一个用户对应一份宝宝档案</small></div>' +
          '<span class="ps-login">微信登录 ›</span>' +
        '</div>' +
        '<div class="ps-profile-line"><span>宝宝月龄</span><b>6–8 个月 ›</b></div>' +
      '</div>' +

      '<div class="ps-membership">' +
        '<h5>✨ 玩伴会员</h5>' +
        '<p>会员权益以购买页面实际展示为准。会员权益不自动包含单独收费的付费主题，付费主题需单独购买。</p>' +
        '<div class="ps-cta">会员与付费主题是两种不同权益</div>' +
      '</div>' +

      '<div class="ps-membership">' +
        '<h5>🎁 邀请好友</h5>' +
        '<p>参与邀请奖励活动，好友成功注册并完成邀请绑定后，邀请人与被邀请人双方各获得 3 天会员，无需打卡门槛，具体条件以活动页面说明为准。</p>' +
      '</div>' +

      '<div class="ps-menu">' +
        '<div><span>✆ 客服微信 HiChengchen01</span><span class="ps-login">复制</span></div>' +
        '<div><span>✎ 意见反馈</span><span>›</span></div>' +
        '<div><span>▤ 用户协议与隐私保护</span><span>›</span></div>' +
      '</div>' +
      '<p class="ps-demo-label">以上为示例演示，非真实用户数据</p>' +
    '</div>';
  }

  // ---------------- 活动预览 ----------------
  function selectDemoActivity(id) {
    var act = ACTIVITIES[id];
    var pills = document.querySelectorAll('#agePills button');
    pills.forEach(function (btn) {
      if (btn.getAttribute('data-activity') === id) btn.classList.add('active');
      else btn.classList.remove('active');
    });

    var box = document.getElementById('activityDemoContent');
    if (!box || !act) return;
    box.innerHTML = '<div class="demo-grid">' +
      '<div class="demo-visual"><span class="demo-emoji" aria-hidden="true">' + act.emoji + '</span><span class="demo-badge">' + act.badge + '</span></div>' +
      '<div class="demo-info">' +
        '<h4>' + act.title + '</h4>' +
        '<p class="demo-subtitle">' + act.subtitle + '</p>' +
        '<p class="demo-desc">' + act.desc + '</p>' +
        '<div class="demo-meta">' +
          '<div class="demo-meta-box cream"><p>🧺 所需日常物品</p><span>' + act.material + '</span></div>' +
          '<div class="demo-meta-box tint"><p>🌱 宝宝收获</p><span>' + act.benefit + '</span></div>' +
        '</div>' +
        '<p class="ps-demo-label" style="text-align:left;margin-top:14px">来源：已审核通过的适龄活动，全部免费开放</p>' +
      '</div>' +
    '</div>';
  }

  // ---------------- 弹窗 ----------------
  function openQrModal() {
    var m = document.getElementById('qrModal');
    if (!m) return;
    m.classList.add('open');
    m.setAttribute('aria-hidden', 'false');
    document.body.style.overflow = 'hidden';
  }

  function closeQrModal(event) {
    // 点击遮罩关闭（若事件来自内容区则由 onclick stopPropagation 拦截）
    var m = document.getElementById('qrModal');
    if (!m) return;
    m.classList.remove('open');
    m.setAttribute('aria-hidden', 'true');
    document.body.style.overflow = '';
  }

  // ---------------- 复制客服微信 ----------------
  function copyServiceWechat() {
    var textEl = document.getElementById('wechatIdText');
    var text = textEl ? textEl.textContent.trim() : 'HiChengchen01';
    var done = function () { showToast('已复制客服微信号：' + text); };
    var fallback = function () {
      try {
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        var ok = document.execCommand('copy');
        document.body.removeChild(ta);
        if (ok) done(); else showToast('请手动复制：' + text);
      } catch (e) {
        showToast('请手动复制：' + text);
      }
    };
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).then(done).catch(fallback);
    } else {
      fallback();
    }
  }

  // ---------------- Toast ----------------
  var toastTimer = null;
  function showToast(msg) {
    var t = document.getElementById('toast');
    if (!t) return;
    t.textContent = msg;
    t.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove('show'); }, 2400);
  }

  // ---------------- 移动端导航 ----------------
  function setupMobileNav() {
    var toggle = document.getElementById('menuToggle');
    var nav = document.getElementById('mobileNav');
    if (!toggle || !nav) return;
    toggle.addEventListener('click', function () {
      var willShow = nav.hasAttribute('hidden');
      if (willShow) nav.removeAttribute('hidden');
      else nav.setAttribute('hidden', '');
      toggle.setAttribute('aria-expanded', willShow ? 'true' : 'false');
    });
    nav.querySelectorAll('a').forEach(function (a) {
      a.addEventListener('click', function () {
        nav.setAttribute('hidden', '');
        toggle.setAttribute('aria-expanded', 'false');
      });
    });
  }

  // ---------------- 暴露到全局（与 HTML 内联事件兼容） ----------------
  window.switchPhoneTab = function (tab) { currentPhoneTab = tab; renderPhoneScreen(); };
  window.triggerPolaroid = function () { polaroidCompleted = true; renderPhoneScreen(); showToast('已生成拍立得纪念卡（示例数据）'); };
  window.changeMood = function (mood) { selectedMood = mood; renderPhoneScreen(); };
  window.selectDemoActivity = selectDemoActivity;
  window.openQrModal = openQrModal;
  window.closeQrModal = closeQrModal;
  window.copyServiceWechat = copyServiceWechat;

  // ---------------- 初始化 ----------------
  document.addEventListener('DOMContentLoaded', function () {
    renderPhoneScreen();
    selectDemoActivity('act-01');
    setupMobileNav();

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') closeQrModal();
    });
  });
})();
