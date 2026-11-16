const { resolveCoverUrl } = require('../../utils/activity-cover');

/** 选图返回后的幽灵点击屏蔽窗口：原生相册收起时部分机型会补发一次 tap */
const GHOST_TAP_WINDOW_MS = 1200;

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
    durationMinutes: 1,
    customPhoto: '',
    currentIndex: 0,
    /** 查看模式：补齐封面后的展示用列表（老记录的 coverImage 可能为空） */
    viewList: [],
    /** 查看模式：当前这一张（WXML 只做简单取值，复杂逻辑都放 JS） */
    viewCurrent: {},
    /** 相册是否已保存成功（仅用于区分文案，不影响足迹落库） */
    albumSaved: false,
    savingPoster: false,
    moodOptions: [
      { emoji: '😍', text: '开心' },
      { emoji: '😊', text: '专注' },
      { emoji: '🥱', text: '累了' }
    ],
    selectedMood: { emoji: '😍', text: '开心' }
  },
  observers: {
    'visible, records, initialIndex, mode': function(val) {
      if (!val) return;
      // 每次重新打开都重置内部守卫，保证「一次打开只关一次」不会跨会话失效
      this._closed = false;
      this._choosingPhoto = false;
      this._lastMediaAt = 0;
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
        selectedMood: { emoji: '😍', text: '开心' }
      });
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
     * 保存海报到相册。
     *
     * 注意职责边界：这里只负责「相册」，不负责「成长足迹」。
     * 旧版在这里弹「保存成功 🎉」，用户以为足迹也存好了，退出时又弹
     * 「云端同步失败」，两句提示互相打脸 —— 现在相册结果只播报相册。
     */
    handleSavePoster() {
      if (this.data.savingPoster) return;
      this.setData({ savingPoster: true });
      wx.showLoading({ title: '生成打卡海报中...' });
      const query = this.createSelectorQuery();
      query.select('#posterCanvas')
        .fields({ node: true, size: true })
        .exec(async (res) => {
          if (!res[0] || !res[0].node) {
            wx.hideLoading();
            this.setData({ savingPoster: false });
            wx.showToast({ title: '画布初始化失败', icon: 'none' });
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
                      wx.showToast({ title: '已保存到相册', icon: 'success', duration: 1600 });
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
                        wx.showToast({ title: '图片未保存到相册', icon: 'none' });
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
              wx.showToast({ title: '生成图片失败', icon: 'none' });
            }
          });
        });
    },

    preventProp() {},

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
      return false;
    },

    handleClose(meta) {
      // 一次打开只允许关闭一次：遮罩与按钮可能先后各触发一次
      if (this._closed) return;
      this._closed = true;

      if (this.data.mode === 'view') {
        this.triggerEvent('close', { mode: 'view' });
        return;
      }
      this.triggerEvent('close', {
        mode: 'create',
        fromOverlay: !!(meta && meta.fromOverlay),
        customPhoto: this.data.customPhoto,
        albumSaved: this.data.albumSaved,
        mood: `${this.data.selectedMood.emoji} ${this.data.selectedMood.text}`
      });
    },

    /** 查看模式：取消（不写任何数据） */
    handleCancelView() {
      this.triggerEvent('close', { mode: 'view' });
    },

    handleChoosePhoto() {
      // 只读查看模式不允许换图：历史足迹只能看，不能误触改成编辑态
      if (this.data.mode === 'view') return;
      if (this._choosingPhoto) return;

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
    }
  }
});
