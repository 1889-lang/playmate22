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
    stateMessage: { type: String, value: '' }
  },
  methods: {
    preventProp() {},
    handleClose() {
      this.triggerEvent('close');
    },
    onRetryTap() {
      this.triggerEvent('retry');
    },
    // 两个方法名均实现，杜绝任何命名冲突报错
    onFinishTap() {
      this.triggerEvent('finish', { activity: this.data.activity });
    },
    handleFinish() {
      this.triggerEvent('finish', { activity: this.data.activity });
    }
  }
});
