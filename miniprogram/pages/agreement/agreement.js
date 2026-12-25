/**
 * 协议展示页（用户服务协议 / 隐私政策 共用）
 * 通过 URL 参数 type=service|privacy 区分，全文来自 utils/agreements.js。
 */
const { getAgreement } = require('../../utils/agreements');

Page({
  data: {
    title: '',
    html: '',
  },

  onLoad(options) {
    const type = options && options.type === 'privacy' ? 'privacy' : 'service';
    const doc = getAgreement(type);
    this.setData({ title: doc.title, html: doc.content });
    wx.setNavigationBarTitle({ title: doc.title });
  },
});
