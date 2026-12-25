Component({
  properties: {
    visible: { type: Boolean, value: false },
    activity: { type: Object, value: null },
    /**
     * 详情加载状态（由页面驱动，默认 ok 保持旧行为）：
     *   loading  请求中
     *   ok       服务器返回完整内容
     *   locked   403 权益不足（付费主题）
     *   notfound 404 不存在/已下架
     *   error    网络错误/超时
     */
    state: { type: String, value: 'ok' },
    stateMessage: { type: String, value: '' },
    /** 服务端拒绝码：THEME_PURCHASE_REQUIRED → 购买主题；其余按会员解锁处理 */
    lockCode: { type: String, value: '' }
  },
  methods: {
    preventProp() {},
    handleClose() {
      this.triggerEvent('close');
    },
    onRetryTap() {
      this.triggerEvent('retry');
    },
    /** 锁定态：开通会员（页面负责唤起统一会员购买弹窗） */
    onUnlockTap() {
      this.triggerEvent('unlock');
    },
    /**
     * 记录这次陪玩：打开详情即可查看玩法，点此按钮直接进入现有
     * 拍立得 / 心情反馈 / 打卡确认流程（页面负责打开，是否落库仍由最终保存决定）。
     * 不再区分「开始 / 结束」，也不写任何计时或进行中状态。
     */
    onRecordTap() {
      this.triggerEvent('record', { activity: this.data.activity });
    },
    /**
     * 邀请好友一起玩同款：分享按钮用 open-type="share" 触发宿主页 onShareAppMessage，
     * 这里只发事件供需要时埋点/扩展；分享内容与落地路径完全由页面统一生成。
     * 分享是可选的，不影响「记录这次陪玩」，也不产生任何记录或奖励。
     */
    onShareTap() {
      this.triggerEvent('share', { activity: this.data.activity });
    }
  }
});
