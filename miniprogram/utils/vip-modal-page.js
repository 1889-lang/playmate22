/**
 * 会员弹窗 × 自定义 TabBar 显隐协调（方案A：弹窗打开时隐藏 TabBar，关闭时恢复）
 *
 * 由承载会员弹窗的页面调用，不假设 this.getTabBar() 一定可用（非 Tab 页 / 低版本均安全跳过）。
 * 每个页面拥有独立的 custom-tab-bar 实例，按实例 setData 互不影响。
 *
 * 用法（页面内）：
 *   openVipModal: () => vipModalPage.open(this)                 // 打开弹窗 + 隐藏 TabBar
 *   closeVipModal: () => vipModalPage.close(this)               // 关闭弹窗 + 恢复 TabBar
 *   onHide: () => vipModalPage.forceCloseOnPageHide(this)       // 离开页面强制关弹窗 + 恢复 TabBar
 *   onUnload: () => vipModalPage.showTabBar(this)               // 卸载兜底恢复 TabBar
 */

/** 取页面 TabBar 实例（安全：getTabBar 不存在或返回空均跳过） */
function getTabBar(page) {
  if (page && typeof page.getTabBar === 'function') {
    return page.getTabBar() || null;
  }
  return null;
}

/** 隐藏 TabBar（已在隐藏态则不重复 setData） */
function hideTabBar(page) {
  const tabBar = getTabBar(page);
  if (tabBar && tabBar.setData && tabBar.data && tabBar.data.hidden !== true) {
    tabBar.setData({ hidden: true });
  }
}

/** 恢复 TabBar（已在显示态则不重复 setData） */
function showTabBar(page) {
  const tabBar = getTabBar(page);
  if (tabBar && tabBar.setData && tabBar.data && tabBar.data.hidden !== false) {
    tabBar.setData({ hidden: false });
  }
}

/** 弹窗打开：isVipModalOpen=true + 隐藏 TabBar；extraPatch 允许页面附带自己的状态（如 isModalOpen:false） */
function open(page, extraPatch) {
  const patch = Object.assign({}, extraPatch || {}, { isVipModalOpen: true });
  hideTabBar(page);
  page.setData(patch);
}

/** 弹窗关闭：isVipModalOpen=false + 恢复 TabBar；覆盖关闭按钮/遮罩/支付成功/取消等全部关闭路径 */
function close(page, extraPatch) {
  const patch = Object.assign({}, extraPatch || {}, { isVipModalOpen: false });
  showTabBar(page);
  page.setData(patch);
}

/**
 * 页面 onHide 强制复位：离开页面必须关弹窗 + 恢复 TabBar。
 * 根因：Tab 页实例常驻、switchTab 不触发 onLoad，若无 onHide 处理，
 * 弹窗的 data 状态会跨 Tab 残留，切回时原样恢复。
 *
 * 例外：组件支付流程进行中（paying=true）不强制关闭，避免打断支付；
 * 此时 TabBar 保持隐藏，回到页面 onShow 的兜底恢复会处理显隐。
 */
function forceCloseOnPageHide(page) {
  if (!page || !page.data || page.data.isVipModalOpen !== true) {
    // 弹窗本就未打开：仅兜底恢复 TabBar，防止任何异常导致的常驻隐藏
    showTabBar(page);
    return;
  }
  const modal = typeof page.selectComponent === 'function' ? page.selectComponent('#vipModal') : null;
  if (modal && modal.data && modal.data.paying === true) {
    return; // 支付中：不关闭弹窗也不恢复 TabBar，onShow 兜底处理
  }
  close(page);
}

module.exports = { open, close, hideTabBar, showTabBar, forceCloseOnPageHide };
