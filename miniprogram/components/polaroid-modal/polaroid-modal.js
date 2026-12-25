const { resolveCoverUrl } = require('../../utils/activity-cover');
const { commitFootprint, MESSAGES } = require('../../utils/footprint-commit');
const privacy = require('../../utils/privacy');

/** 选图返回后的幽灵点击屏蔽窗口：原生相册收起时部分机型会补发一次 tap */
const GHOST_TAP_WINDOW_MS = 1200;

/** 成功提示停留时长：让「保存成功！」被看见，再自动收起弹层 */
const AUTO_CLOSE_DELAY_MS = 800;

/** 相册动作的独立文案：不复用成长记录的措辞，避免用户以为记录也一起存好了 */
const ALBUM_COPY = {
  success: '已保存到相册',
  fail: '保存到相册失败，请重试',
};

/**
 * 成长记录是否真的存完整了。
 * 本地写入成功 + 服务端不是失败（游客/接口未启用属跳过，不算失败）才算成功；
 * local=ok 但 cloud=failed 必须按失败处理，不能因为本地缓存写成功就谎报成功。
 */
function isRecordSaved(result) {
  return !!result && result.local === 'ok' && result.cloud !== 'failed';
}

Component({
  properties: {
    visible: { type: Boolean, value: false },
    record: { type: Object, value: null },
    /** 查看模式：同一活动/日期的全部足迹记录（多图滑动查看） */
    records: { type: Array, value: [] },
    /** 查看模式：默认展示第几张 */
    initialIndex: { type: Number, value: 0 },
    /** 'create' 新建打卡（可换图、选心情、保存）| 'view' 历史只读查看 */
    mode: { type: String, value: 'create' }
  },
  data: {
    todayDate: '',
    customPhoto: '',
    currentIndex: 0,
    /** 查看模式：补齐封面后的展示用列表（老记录的 coverImage 可能为空） */
    viewList: [],
    /** 查看模式：当前这一张（WXML 只做简单取值，复杂逻辑都放 JS） */
    viewCurrent: {},
    /** 相册是否已保存成功（仅用于区分文案，不影响足迹落库） */
    albumSaved: false,
    savingPoster: false,
    /** 成长记录保存中：按钮禁用、屏蔽关闭，避免落库与关闭竞态 */
    saving: false,
    moodOptions: [
      { emoji: '😍', text: '开心' },
      { emoji: '😊', text: '专注' },
      { emoji: '🥱', text: '累了' }
    ],
    selectedMood: { emoji: '😍', text: '开心' },
    /** 隐私授权提示弹层：仅在调用隐私接口（换图/存相册）且微信侧未同步同意时显示 */
    showPrivacyModal: false
  },
  observers: {
    'visible, records, initialIndex, mode': function(val) {
      if (!val) return;
      // 每次重新打开都重置内部守卫，保证「一次打开只关一次」不会跨会话失效
      this._closed = false;
      this._choosingPhoto = false;
      this._lastMediaAt = 0;
      this._saving = false;
      this._saved = false;
      // 隐私弹层不跨会话残留：重新打开时丢弃上轮待重放动作并收起弹层
      this._pendingPrivacyAction = null;
      this.setData({ showPrivacyModal: false });
      // 上一轮如果还挂着自动关闭定时器，必须清掉，否则会关掉新打开的弹层
      this._clearCloseTimer();
      const viewRecords = this.data.records || [];
      if (this.data.mode === 'view') {
        const max = Math.max(viewRecords.length - 1, 0);
        const idx = Math.min(Math.max(this.data.initialIndex || 0, 0), max);
        // 历史足迹的 coverImage 可能是空串（活动无封面 / 用户未拍照），
        // 这里用与活动列表同一套映射补一次，避免查看时是一片灰块
        const viewList = viewRecords.map((item) => {
          const raw = item && item.coverImage;
          let coverImage = raw || '';
          if (!coverImage) {
            coverImage = resolveCoverUrl({
              id: (item && item.activityId) || '',
              title: (item && item.activityTitle) || ''
            });
          }
          return Object.assign({}, item, { coverImage: coverImage });
        });
        this.setData({
          currentIndex: idx,
          viewList: viewList,
          viewCurrent: viewList[idx] || {}
        });
        return;
      }
      const d = new Date();
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, '0');
      const day = String(d.getDate()).padStart(2, '0');
      this.setData({
        todayDate: `${y}-${m}-${day}`,
        customPhoto: '',
        albumSaved: false,
        savingPoster: false,
        saving: false,
        selectedMood: { emoji: '😍', text: '开心' }
      });
    }
  },
  lifetimes: {
    /** 组件销毁时清掉待执行的自动关闭，避免定时器打在已卸载的实例上 */
    detached() {
      if (this._closeTimer) {
        clearTimeout(this._closeTimer);
        this._closeTimer = null;
      }
      // 隐私弹层展示中销毁组件：丢弃待重放动作，避免闭包在已卸载实例上执行
      this._pendingPrivacyAction = null;
    }
  },
  methods: {
    /** 当前正在查看/编辑的记录（查看模式取轮播当前项） */
    currentRecord() {
      if (this.data.mode === 'view') {
        const list = this.data.viewList && this.data.viewList.length
          ? this.data.viewList
          : (this.data.records || []);
        return list[this.data.currentIndex] || {};
      }
      return this.data.record || {};
    },

    /**
     * 保存图片到手机相册。
     *
     * 职责边界：这里只负责「相册」，不负责成长记录，也不触发弹层关闭。
     * 相册是独立动作，用户可能只想存一张图分享，所以无论成功失败都不关闭弹层。
     */
    /**
     * 保存图片到相册入口（隐私闸门）。
     * 先同步微信隐私同意状态，再进入真正的绘制/保存流程（_doSavePoster）。
     * 这样弹出隐私提示时尚未开启 loading，不会出现「保存中 yet 等授权」的错位。
     */
    handleSavePoster() {
      if (this.data.savingPoster) return;
      if (this.data.showPrivacyModal) return;
      this._privacyGate(() => {
        if (this.data.savingPoster) return;
        this._doSavePoster();
      });
    },

    /** 真正的海报绘制与保存流程（原 handleSavePoster 主体） */
    _doSavePoster() {
      this.setData({ savingPoster: true });
      wx.showLoading({ title: MESSAGES.saving });
      const query = this.createSelectorQuery();
      query.select('#posterCanvas')
        .fields({ node: true, size: true })
        .exec(async (res) => {
          if (!res[0] || !res[0].node) {
            wx.hideLoading();
            this.setData({ savingPoster: false });
            wx.showToast({ title: ALBUM_COPY.fail, icon: 'none' });
            return;
          }
          const canvas = res[0].node;
          const ctx = canvas.getContext('2d');
          const dpr = wx.getSystemInfoSync().pixelRatio || 2;
          const width = 320;
          const height = 480;

          canvas.width = width * dpr;
          canvas.height = height * dpr;
          ctx.scale(dpr, dpr);

          // 1. 绘制拍立得暖白背景底卡
          ctx.fillStyle = '#FAF9F2';
          ctx.fillRect(0, 0, width, height);

          // 2. 绘制插画相框
          ctx.fillStyle = '#FFFFFF';
          ctx.fillRect(20, 20, 280, 280);

          // 3. 绘制活动插画
          const act = this.currentRecord();
          const imgUrl = (this.data.mode === 'create' && this.data.customPhoto)
            ? this.data.customPhoto
            : (act.coverImage || 'https://api.wanmate.cn/assets/activities/tummy_crawling_detail.png');

          try {
            const img = canvas.createImage();
            await new Promise((resolve) => {
              img.onload = resolve;
              img.onerror = resolve;
              img.src = imgUrl;
            });
            ctx.drawImage(img, 24, 24, 272, 272);
          } catch (e) {}

          // 4. 绘制文字信息
          ctx.fillStyle = '#2D3748';
          ctx.font = 'bold 16px sans-serif';
          const title = act.activityTitle || '亲子互动时光';
          ctx.fillText(title, 24, 330);

          ctx.fillStyle = '#718096';
          ctx.font = '12px sans-serif';
          const dateStr = act.date || new Date().toISOString().split('T')[0];
          ctx.fillText(`打卡日期：${dateStr}  ·  陪伴宝宝成长`, 24, 355);

          // 5. 绘制分割虚线
          ctx.strokeStyle = '#E2E8F0';
          ctx.setLineDash([4, 4]);
          ctx.beginPath();
          ctx.moveTo(24, 380);
          ctx.lineTo(296, 380);
          ctx.stroke();

          // 6. 绘制右下角小程序码
          try {
            const qrImg = canvas.createImage();
            await new Promise((resolve) => {
              qrImg.onload = resolve;
              qrImg.onerror = resolve;
              qrImg.src = '/assets/images/gh_qrcode.png';
            });
            ctx.drawImage(qrImg, 236, 395, 60, 60);
          } catch (e) {}

          // 7. 绘制左下角扫码提示
          ctx.fillStyle = '#4D7C5F';
          ctx.font = 'bold 13px sans-serif';
          ctx.fillText('长按识别小程序码', 24, 415);
          ctx.fillStyle = '#A0AEC0';
          ctx.font = '11px sans-serif';
          ctx.fillText('和我一起记录宝宝互动', 24, 435);

          // 导出图片并保存到相册
          wx.canvasToTempFilePath({
            canvas,
            success: (tempRes) => {
              const fs = wx.getFileSystemManager();
              const actName = (act.activityTitle || '亲子互动').replace(/[\/\:*?"<>|]/g, '').trim();
              const nowStr = (act.date || '').replace(/-/g, '') || Date.now();
              const friendlyFileName = `${actName}_打卡_${nowStr}.png`;
              const targetPath = `${wx.env.USER_DATA_PATH}/${friendlyFileName}`;

              // 复制/写入为带活动名称的文件
              fs.saveFile({
                tempFilePath: tempRes.tempFilePath,
                filePath: targetPath,
                success: (saveRes) => {
                  const finalPath = saveRes.savedFilePath || targetPath;
                  wx.saveImageToPhotosAlbum({
                    filePath: finalPath,
                    success: () => {
                      wx.hideLoading();
                      this.setData({ savingPoster: false, albumSaved: true });
                      wx.showToast({ title: ALBUM_COPY.success, icon: 'success', duration: 1600 });
                    },
                    fail: (err) => {
                      wx.hideLoading();
                      this.setData({ savingPoster: false });
                      if (err.errMsg && err.errMsg.includes('auth deny')) {
                        wx.showModal({
                          title: '需要相册权限',
                          content: '请允许保存到相册以分享到朋友圈',
                          confirmText: '去授权',
                          success: (authRes) => {
                            if (authRes.confirm) wx.openSetting();
                          }
                        });
                      } else {
                        wx.showToast({ title: ALBUM_COPY.fail, icon: 'none' });
                      }
                    }
                  });
                },
                fail: () => {
                  // 降级直接保存原临时文件
                  wx.saveImageToPhotosAlbum({
                    filePath: tempRes.tempFilePath,
                    complete: () => {
                      wx.hideLoading();
                      this.setData({ savingPoster: false });
                    }
                  });
                }
              });
            },
            fail: () => {
              wx.hideLoading();
              this.setData({ savingPoster: false });
              wx.showToast({ title: ALBUM_COPY.fail, icon: 'none' });
            }
          });
        });
    },

    preventProp() {},

    /**
     * 邀请好友一起玩同款：分享按钮 open-type="share" 触发宿主页 onShareAppMessage，
     * 分享的是当前正在记录的同款活动（页面从 currentRecord 取活动信息）。
     * 纯可选动作：不写记录、不触发打卡、取消分享不影响保存，也不产生任何奖励。
     */
    onShareTap() {
      this.triggerEvent('share', { record: this.data.record });
    },

    /**
     * 遮罩点击关闭。
     *
     * 三层防线，专治「选完相册图片弹层就没了」：
     *   1) 只有点在遮罩本身（id=polaroidOverlay）才算，任何子元素都不触发；
     *   2) 选图返回后 1.2s 内的点击一律忽略（部分安卓/iOS 机型会在原生相册
     *      收起时向原触点补发一次 tap，旧版 800ms 窗口不够）；
     *   3) 选图请求在途 / 正在生成海报时同样忽略。
     */
    handleOverlayTap(e) {
      const target = (e && e.target) || {};
      if (target.id !== 'polaroidOverlay') return;
      if (this._isGhostTap()) return;
      this.handleClose({ fromOverlay: true });
    },

    /** 是否处于「幽灵点击」屏蔽窗口内 */
    _isGhostTap() {
      if (this._choosingPhoto) return true;
      if (this._lastMediaAt && Date.now() - this._lastMediaAt < GHOST_TAP_WINDOW_MS) return true;
      if (this.data.savingPoster) return true;
      // 保存成长记录期间同样不接受遮罩关闭，否则会和自动关闭抢同一个弹层
      if (this.data.saving) return true;
      return false;
    },

    /** 新建模式回传给页面的事件体（关闭/自动关闭共用） */
    _closePayload(extra) {
      return Object.assign({
        mode: 'create',
        customPhoto: this.data.customPhoto,
        albumSaved: this.data.albumSaved,
        mood: `${this.data.selectedMood.emoji} ${this.data.selectedMood.text}`
      }, extra || {});
    },

    handleClose(meta) {
      // 保存中不接受关闭：此时落库还没回来，提前关会丢结果/触发二次落库
      if (this.data.mode !== 'view' && this.data.saving) return;
      // 一次打开只允许关闭一次：遮罩、×、自动关闭可能先后各触发一次
      if (this._closed) return;
      this._closed = true;

      if (this.data.mode === 'view') {
        this.triggerEvent('close', { mode: 'view' });
        return;
      }
      this.triggerEvent('close', this._closePayload({
        fromOverlay: !!(meta && meta.fromOverlay),
        // 已经保存成功、只是还在 800ms 展示窗口里：父页面不能再落库一次
        saved: this._saved === true
      }));
    },

    /**
     * 新建模式：保存这条成长记录（写本地 + 上传服务端），并决定弹层去留。
     *
     * 对外只有三种播报，全部不含内部技术词：
     *   保存中… → 保存成功！（停留 800ms 后自动关闭）→ 回到进入前的页面
     *   保存失败，请重试（不关闭，保留照片与心情，可直接再点一次）
     *
     * 成功与否只看 commitFootprint 的 local/cloud 双状态：
     * local=ok 但 cloud=failed 同样按失败处理，不谎报成功。
     */
    handleSaveFootprint() {
      // 只读模式没有保存入口，兜底拦截
      if (this.data.mode === 'view') return;
      // 连点/重复回调只走一次；已保存成功（等自动关闭）也不再提交
      if (this._saving || this._saved) return;

      const record = this.data.record;
      if (!record || !record.activityTitle) {
        try { wx.showToast({ title: MESSAGES.fail, icon: 'none', duration: 2000 }); } catch (e) {}
        return;
      }

      const finalRecord = Object.assign({}, record, {
        coverImage: this.data.customPhoto || record.coverImage,
        mood: `${this.data.selectedMood.emoji} ${this.data.selectedMood.text}`
      });

      this._saving = true;
      this.setData({ saving: true });
      try { wx.showLoading({ title: MESSAGES.saving, mask: true }); } catch (e) {}

      // silent：loading/toast 由本组件统一播报，避免和 commitFootprint 互相覆盖
      Promise.resolve(commitFootprint(finalRecord, { silent: true }))
        .then((res) => this._afterSave(res))
        .catch(() => this._afterSave({ local: 'fail', cloud: 'none' }));
    },

    /** 保存结果落地：成功→提示后自动关闭；失败→留在原地可重试 */
    _afterSave(result) {
      try { wx.hideLoading(); } catch (e) {}
      this._saving = false;
      this.setData({ saving: false });

      if (isRecordSaved(result)) {
        this._notifySavedThenClose();
        return;
      }
      try { wx.showToast({ title: MESSAGES.fail, icon: 'none', duration: 2000 }); } catch (e) {}
    },

    /** 成功提示 + 延时自动关闭（只安排一次，重复成功回调不会排多个定时器） */
    _notifySavedThenClose() {
      // 已经关过了（用户手动关 / 上一次成功已排过定时器）：不再排，也不重复弹提示
      if (this._closed) return;

      // 记下「这条已经存好了」：展示窗口内用户手动关闭，父页面不得再落库一次
      this._saved = true;

      try {
        wx.showToast({ title: MESSAGES.success, icon: 'success', duration: AUTO_CLOSE_DELAY_MS });
      } catch (e) {}

      this._clearCloseTimer();
      this._closeTimer = setTimeout(() => {
        this._closeTimer = null;
        // 用户在 800ms 内自己关掉了：不再重复触发
        if (this._closed) return;
        this._closed = true;
        this.triggerEvent('close', this._closePayload({ saved: true, auto: true }));
      }, AUTO_CLOSE_DELAY_MS);
    },

    /** 清掉待执行的自动关闭（重新打开 / 组件销毁时用） */
    _clearCloseTimer() {
      if (this._closeTimer) {
        clearTimeout(this._closeTimer);
        this._closeTimer = null;
      }
    },

    /**
     * 查看模式：取消（不写任何数据）。
     * 只读底部的「关闭」按钮已移除（关闭统一走右上角 ×），方法保留供外部调用/兼容旧入口。
     * 新建模式唯一主按钮「保存纪念卡」走 handleSaveFootprint（写记录后自动关闭），
     * × 关闭仍走 handleClose。handleSavePoster（保存到相册）方法体保留但已无 UI 入口。
     */
    handleCancelView() {
      this.triggerEvent('close', { mode: 'view' });
    },

    /**
     * 隐私授权闸门（2026-11-18 提审整改）。
     *
     * 微信官方流程：调用隐私接口（wx.chooseMedia / wx.saveImageToPhotosAlbum）前，
     * 必须已同步用户同意《小程序用户隐私保护指引》。这里用 getPrivacySetting 主动预检：
     *  - needAuthorization=true → 记录待执行动作、显示弹层；用户点「同意并继续」
     *    （button open-type=agreePrivacyAuthorization 完成同步）后再重放动作；
     *  - 无需授权 / 不支持 / 查询异常 → 立即执行动作，走微信官方弹窗兜底。
     *
     * 拒绝（点「暂不使用」）只取消当前这一个隐私动作，不影响浏览、活动、足迹落库、
     * 登录、购买、邀请等任何无关流程，也不写入任何数据。
     */
    _privacyGate(action) {
      const run = () => {
        if (typeof action === 'function') action();
      };
      privacy.getPrivacySetting().then((res) => {
        if (res && res.needAuthorization) {
          // 授权正在展示时，避免重复入队
          this._pendingPrivacyAction = run;
          this.setData({ showPrivacyModal: true });
        } else {
          run();
        }
      });
    },

    /** 用户在隐私弹层点「同意并继续」：agreePrivacyAuthorization 已完成微信侧同步，重放动作 */
    handleAgreePrivacy() {
      const pending = this._pendingPrivacyAction;
      this._pendingPrivacyAction = null;
      this.setData({ showPrivacyModal: false });
      if (typeof pending === 'function') pending();
    },

    /** 用户在隐私弹层点「暂不使用」：只取消本次隐私动作，不触发任何数据变更 */
    handleDeclinePrivacy() {
      this._pendingPrivacyAction = null;
      this.setData({ showPrivacyModal: false });
    },

    /** 用户在隐私弹层点「查看隐私政策」：打开公众平台配置的《小程序用户隐私保护指引》 */
    handleOpenPrivacyContract() {
      privacy.openPrivacyContract();
    },

    handleChoosePhoto() {
      // 只读查看模式不允许换图：历史足迹只能看，不能误触改成编辑态
      if (this.data.mode === 'view') return;
      if (this._choosingPhoto) return;
      // 隐私弹层展示中，忽略重复点击
      if (this.data.showPrivacyModal) return;

      this._privacyGate(() => {
        // 异步回调期间用户可能已关闭弹层或切换模式，二次校验守卫
        if (this.data.mode === 'view' || this._choosingPhoto) return;
        this._choosingPhoto = true;
        this._lastMediaAt = Date.now();

        wx.chooseMedia({
          count: 1,
          mediaType: ['image'],
          sourceType: ['album', 'camera'],
          success: (res) => {
            if (res && res.tempFiles && res.tempFiles.length > 0) {
              this.setData({ customPhoto: res.tempFiles[0].tempFilePath, albumSaved: false });
            }
          },
          fail: () => {},
          complete: () => {
            // 原生相册收起时刻：之后的补发点击要挡掉
            this._lastMediaAt = Date.now();
            this._choosingPhoto = false;
          }
        });
      });
    },

  onSwiperChange(e) {
    const idx = (e && e.detail && e.detail.current) || 0;
    const list = this.data.viewList || [];
    this.setData({
      currentIndex: idx,
      viewCurrent: list[idx] || {}
    });
  },

    /** 上一张（多图时提供确定性入口，不依赖手势） */
    goPrev() {
      this._goTo(this.data.currentIndex - 1);
    },

    /** 下一张 */
    goNext() {
      this._goTo(this.data.currentIndex + 1);
    },

    _goTo(index) {
      const list = this.data.viewList || [];
      const total = list.length;
      if (total <= 1) return;
      const idx = ((index % total) + total) % total; // 环形取模，首尾可循环
      this.setData({
        currentIndex: idx,
        viewCurrent: list[idx] || {}
      });
    },

    handleSelectMood(e) {
      const idx = e.currentTarget.dataset.index;
      const mood = this.data.moodOptions[idx];
      if (mood) this.setData({ selectedMood: mood });
    },

    /** 弹层每次打开时重置内部守卫（父组件 visible 由 false → true 时调用） */
    resetGuards() {
      this._closed = false;
      this._choosingPhoto = false;
      this._lastMediaAt = 0;
      this._saving = false;
      this._saved = false;
      this._clearCloseTimer();
    }
  }
});
