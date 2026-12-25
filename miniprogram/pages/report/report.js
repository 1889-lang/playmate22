/**
 * 成长小报制作页（P1 本地生成 + P2 可选 AI 陪伴小记，无足迹写回）
 *
 * 数据生命周期：
 *   - 足迹：只读 storage.getFootprintsForScope()，不写回、不上传；
 *   - 照片：仅 this._photoPath + data.photoPath（当前页面内存），
 *     不持久化文件、不写足迹、不上传、离开页面即释放；
 *   - 观察：report-store 的 pm_report_draft_v1，按当前账号分区隔离，
 *     输入防抖 400ms 自动保存，不写回足迹；仅在主动授权并点击生成后发送给服务端；
 *   - 账号切换 / 退出登录：onShow 检测 getScope() 变化后重建模型与观察，不串用。
 *
 * 分享：只走微信原生 onShareAppMessage，返回固定内容；
 *      不把「点击分享按钮」统计成「分享成功」（微信不提供分享成功回调，P1 无埋点）。
 */
var storage = require('../../utils/storage');
var reportData = require('../../utils/report-data');
var reportStore = require('../../utils/report-store');
var reportCanvas = require('../../utils/report-canvas');
var privacy = require('../../utils/privacy');
var reportAi = require('../../utils/report-ai');
var auth = require('../../utils/auth');

var DRAFT_DEBOUNCE_MS = 400;
var OBSERVATION_MAX = 200;

var ALBUM_COPY = {
  success: '已保存到相册',
  fail: '保存失败，请重试',
  generating: '正在生成小报'
};

Page({
  data: {
    model: null,
    blocked: false,
    observation: '',
    photoPath: '',
    coverFailed: false,
    saving: false,
    showPrivacyModal: false,
    aiConsentActive: false,
    aiLoading: false,
    aiMessage: '',
    aiNoteSource: '',
    showAiConsentModal: false,
    aiAgreementChecked: false
  },

  onLoad(options) {
    var raw = (options && options.fid) || '';
    try { this._fid = decodeURIComponent(raw); } catch (e) { this._fid = raw; }
    this._scope = reportStore.getCurrentScope();
    this._photoPath = '';
    this._draftTimer = null;
    this._pendingPrivacyAction = null;
    this._choosingPhoto = false;
    this._aiRequestSeq = 0;
    this._growthNote = '';
    this._build();
  },

  onShow() {
    // 换账号 / 退出登录后：分区变了，重新读本分区的足迹与观察，绝不沿用上一账号内容
    var scope = reportStore.getCurrentScope();
    if (this._scope !== scope) {
      this._scope = scope;
      this._photoPath = '';
      this.setData({ photoPath: '' });
      this._aiRequestSeq += 1;
      this._growthNote = '';
      this._build();
    }
  },

  onHide() {
    this._flushDraft();
  },

  onUnload() {
    this._flushDraft();
    this._pendingPrivacyAction = null;
    this._photoPath = '';
  },

  /** 由真实足迹构建小报模型；记录不在本分区 → blocked 占位 */
  _build() {
    var fid = this._fid;
    if (!fid) {
      this.setData({ blocked: true, model: null });
      return;
    }
    var list = [];
    try { list = storage.getFootprintsForScope() || []; } catch (e) { list = []; }
    var record = null;
    for (var i = 0; i < list.length; i += 1) {
      if (list[i] && String(list[i].id) === String(fid)) { record = list[i]; break; }
    }
    if (!record) {
      this.setData({ blocked: true, model: null });
      return;
    }
    // 观察始终按当前分区读取，不传 scopeKey
    var observation = reportStore.getObservation(fid);
    var model = reportData.buildReportModel(record, observation);
    this._growthNote = '';
    this.setData({
      blocked: false,
      model: model,
      observation: observation,
      coverFailed: false,
      photoPath: this._photoPath || '',
      aiConsentActive: false,
      aiLoading: false,
      aiMessage: '',
      aiNoteSource: '',
      showAiConsentModal: false,
      aiAgreementChecked: false
    });
    this._loadAiConsent();
  },

  /** 只刷新文本模型，不动照片与页面状态 */
  _refreshModel() {
    var fid = this._fid;
    if (!fid) return;
    var list = [];
    try { list = storage.getFootprintsForScope() || []; } catch (e) { list = []; }
    var record = null;
    for (var j = 0; j < list.length; j += 1) {
      if (list[j] && String(list[j].id) === String(fid)) { record = list[j]; break; }
    }
    if (!record) return;
    var model = reportData.buildReportModel(record, this.data.observation);
    this.setData({ model: this._growthNote ? reportData.withGrowthNote(model, this._growthNote) : model });
  },

  onObservationInput(e) {
    var value = String((e && e.detail && e.detail.value) || '').slice(0, OBSERVATION_MAX);
    this.setData({ observation: value });
    if (this._growthNote) {
      this._growthNote = '';
      this._aiRequestSeq += 1;
      this.setData({ aiLoading: false, aiNoteSource: '', aiMessage: '观察已修改，请重新生成陪伴小记' });
      this._refreshModel();
    }
    if (this._draftTimer) clearTimeout(this._draftTimer);
    var self = this;
    this._draftTimer = setTimeout(function () { self._flushDraft(); }, DRAFT_DEBOUNCE_MS);
  },

  /** 防抖落盘：只写 pm_report_draft_v1 的当前分区，不写足迹、不上传 */
  _flushDraft() {
    if (this._draftTimer) {
      clearTimeout(this._draftTimer);
      this._draftTimer = null;
    }
    if (!this._fid) return;
    var ok = reportStore.saveObservation(this._fid, this.data.observation);
    if (!ok) {
      try { wx.showToast({ title: '这次没存上，小报仍可生成', icon: 'none' }); } catch (e) {}
    }
    this._refreshModel();
  },

  onImageError() {
    // 活动封面（可能是网络图）加载失败：预览回退纯色占位，Canvas 侧另有容错
    if (!this._photoPath) this.setData({ coverFailed: true });
  },

  handleChoosePhoto() {
    if (this.data.showPrivacyModal || this._choosingPhoto) return;
    var self = this;
    this._privacyGate(function () {
      self._choosingPhoto = true;
      wx.chooseMedia({
        count: 1,
        mediaType: ['image'],
        sourceType: ['album', 'camera'],
        success: function (res) {
          var file = res && res.tempFiles && res.tempFiles[0];
          if (file && file.tempFilePath) {
            // 仅存当前页面的临时路径；不写 storage、不写足迹、不上传
            self._photoPath = file.tempFilePath;
            self.setData({ photoPath: file.tempFilePath, coverFailed: false });
          }
        },
        fail: function () {},
        complete: function () { self._choosingPhoto = false; }
      });
    });
  },

  handleRemovePhoto() {
    this._photoPath = '';
    this.setData({ photoPath: '', coverFailed: false });
  },

  handleSave() {
    if (this.data.saving || this.data.showPrivacyModal) return;
    var self = this;
    this._privacyGate(function () { self._doSave(); });
  },

  _doSave() {
    var self = this;
    this.setData({ saving: true });
    try { wx.showLoading({ title: ALBUM_COPY.generating, mask: true }); } catch (e) {}

    var query = this.createSelectorQuery();
    query.select('#reportCanvas').fields({ node: true, size: true }).exec(function (res) {
      var hit = res && res[0];
      if (!hit || !hit.node) {
        self._finishSave(false, '生成失败，请重试');
        return;
      }
      var canvas = hit.node;
      var ctx = canvas.getContext('2d');
      var dpr = 2;
      try { dpr = wx.getSystemInfoSync().pixelRatio || 2; } catch (e) { dpr = 2; }

      canvas.width = reportCanvas.CANVAS_W * dpr;
      canvas.height = reportCanvas.CANVAS_H * dpr;
      ctx.scale(dpr, dpr);

      var model = self.data.model;
      if (!model || !model.ok) {
        self._finishSave(false, '生成失败，请重试');
        return;
      }
      var layout = reportCanvas.computeLayout(model);

      // 三张图都允许失败：loadImage 返回 null → render 内回退纯色底 + 首字
      Promise.all([
        self._photoPath ? reportCanvas.loadImage(canvas, self._photoPath) : Promise.resolve(null),
        (!self._photoPath && model.coverUrl && !self.data.coverFailed)
          ? reportCanvas.loadImage(canvas, model.coverUrl)
          : Promise.resolve(null),
        reportCanvas.loadImage(canvas, '/assets/images/gh_qrcode.png')
      ]).then(function (imgs) {
        try {
          reportCanvas.render(ctx, model, layout, {
            photo: imgs[0], cover: imgs[1], qr: imgs[2]
          });
        } catch (e) {
          self._finishSave(false, '生成失败，请重试');
          return;
        }
        wx.canvasToTempFilePath({
          canvas: canvas,
          success: function (r) { self._saveToAlbum(r.tempFilePath); },
          fail: function () { self._finishSave(false, '生成失败，请重试'); }
        });
      }).catch(function () {
        self._finishSave(false, '生成失败，请重试');
      });
    });
  },

  _saveToAlbum(tempFilePath) {
    var self = this;
    wx.saveImageToPhotosAlbum({
      filePath: tempFilePath,
      success: function () { self._finishSave(true, ALBUM_COPY.success); },
      fail: function (err) {
        var denied = err && err.errMsg && /auth deny|auth denied|authorize|permission/i.test(err.errMsg);
        self._finishSave(false, denied ? '' : ALBUM_COPY.fail);
        if (denied) {
          wx.showModal({
            title: '需要相册权限',
            content: '请允许「保存到相册」，才能把小报存进手机。也可以稍后在设置里打开。',
            confirmText: '去设置',
            success: function (r) { if (r.confirm) wx.openSetting(); }
          });
        }
      }
    });
  },

  _finishSave(ok, message) {
    try { wx.hideLoading(); } catch (e) {}
    this.setData({ saving: false });
    if (message) {
      try { wx.showToast({ title: message, icon: ok ? 'success' : 'none', duration: 1600 }); } catch (e) {}
    }
  },

  /** 隐私闸门：与 polaroid-modal 同一套（getPrivacySetting 预检 + 官方同意按钮重放） */
  _privacyGate(action) {
    var self = this;
    privacy.getPrivacySetting().then(function (res) {
      if (res && res.needAuthorization) {
        self._pendingPrivacyAction = action;
        self.setData({ showPrivacyModal: true });
      } else {
        action();
      }
    });
  },

  handleAgreePrivacy() {
    var pending = this._pendingPrivacyAction;
    this._pendingPrivacyAction = null;
    this.setData({ showPrivacyModal: false });
    if (typeof pending === 'function') pending();
  },

  handleDeclinePrivacy() {
    this._pendingPrivacyAction = null;
    this.setData({ showPrivacyModal: false });
    try { wx.showToast({ title: '已取消', icon: 'none' }); } catch (e) {}
  },

  handleOpenPrivacyContract() {
    privacy.openPrivacyContract();
  },

  /** P2：授权状态只读服务端；游客、未审核活动或无活动记录不进入 AI 链路。 */
  _loadAiConsent() {
    var self = this;
    if (!this.data.model || !this.data.model.ok || !this.data.model.isApproved || !auth.getSession().loggedIn) return;
    var seq = this._aiRequestSeq;
    reportAi.getConsent().then(function (res) {
      if (seq !== self._aiRequestSeq) return;
      self.setData({ aiConsentActive: res.active === true, aiMessage: res.ok ? '' : 'AI 服务暂不可用，仍可使用本地陪伴小记' });
    }).catch(function () {
      if (seq !== self._aiRequestSeq) return;
      self.setData({ aiConsentActive: false, aiMessage: 'AI 服务暂不可用，仍可使用本地陪伴小记' });
    });
  },

  handleAiGenerate() {
    if (this.data.aiLoading || !this.data.model || !this.data.model.ok || !this.data.model.isApproved) return;
    if (!auth.getSession().loggedIn) {
      this.setData({ aiMessage: '登录后可选择使用 AI 陪伴小记；本地小报不受影响' });
      return;
    }
    if (!this.data.aiConsentActive) {
      this.setData({ showAiConsentModal: true, aiAgreementChecked: false });
      return;
    }
    this._requestAiNote();
  },

  _requestAiNote() {
    var self = this;
    var seq = ++this._aiRequestSeq;
    this.setData({ aiLoading: true, aiMessage: '正在生成陪伴小记…' });
    reportAi.generate(this.data.model.activityId, this.data.observation).then(function (res) {
      if (seq !== self._aiRequestSeq) return;
      if (!res.ok) {
        self._growthNote = '';
        self.setData({ aiLoading: false, aiNoteSource: '', aiMessage: 'AI 暂不可用，已继续使用本地陪伴小记' });
        self._refreshModel();
        return;
      }
      self._growthNote = res.growthNote;
      var model = reportData.withGrowthNote(self.data.model, res.growthNote);
      self.setData({ model: model, aiLoading: false, aiNoteSource: res.source, aiMessage: '' });
    }).catch(function () {
      if (seq !== self._aiRequestSeq) return;
      self._growthNote = '';
      self.setData({ aiLoading: false, aiNoteSource: '', aiMessage: 'AI 暂不可用，已继续使用本地陪伴小记' });
      self._refreshModel();
    });
  },

  handleAiAgreementChange(e) {
    this.setData({ aiAgreementChecked: !!(e && e.detail && e.detail.value) });
  },

  handleAgreeAiConsent() {
    if (!this.data.aiAgreementChecked || this.data.aiLoading) return;
    var self = this;
    this.setData({ aiLoading: true });
    reportAi.grantConsent().then(function (res) {
      if (!res.ok) {
        self.setData({ aiLoading: false, showAiConsentModal: false, aiMessage: '授权未完成，仍可使用本地陪伴小记' });
        return;
      }
      self.setData({ aiConsentActive: true, showAiConsentModal: false, aiAgreementChecked: false });
      self._requestAiNote();
    }).catch(function () {
      self.setData({ aiLoading: false, showAiConsentModal: false, aiMessage: '授权未完成，仍可使用本地陪伴小记' });
    });
  },

  handleDeclineAiConsent() {
    this.setData({ showAiConsentModal: false, aiAgreementChecked: false, aiLoading: false, aiMessage: '' });
  },

  handleRevokeAiConsent() {
    var self = this;
    reportAi.revokeConsent().then(function (res) {
      self._aiRequestSeq += 1;
      self._growthNote = '';
      self.setData({ aiLoading: false, aiNoteSource: '', aiMessage: res.ok ? '已撤回授权，后续不再发送观察内容' : '撤回失败，请稍后重试' });
      if (res.ok) {
        self.setData({ aiConsentActive: false });
        self._refreshModel();
      }
    }).catch(function () {
      self.setData({ aiMessage: '撤回失败，请稍后重试' });
    });
  },

  handleBack() {
    wx.navigateBack({ delta: 1 });
  },

  /** 隐私弹层内阻止冒泡的空处理器（WXML 中 catchtap 需要绑定存在的方法） */
  preventBubble() {},

  /**
   * 小程序卡片分享：固定内容，不含照片 / 观察 / 昵称 / 足迹 / 活动 ID。
   * 微信不提供分享成功回调，P1 不做任何埋点，也不把按钮点击计为分享成功。
   */
  onShareAppMessage() {
    return reportData.buildShareContent();
  }
});
