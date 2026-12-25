# 玩伴日历｜新建拍立得保存成功自动关闭及提示文案优化 · 交付报告

- 分支：`integration/feature-complete-2026-11-16`（基准提交 `c5f6ae6`，本轮未提交）
- 执行时间：2026-11-16 16:15–16:22
- 范围：新建拍立得保存链路 + 面向用户的提示文案，只读模式零改动（沿用上一任务结果）

---

## 一、实际修改的文件

| 文件 | 改动 |
|---|---|
| `miniprogram/components/polaroid-modal/polaroid-modal.js` | 新增 `saving` 状态、`handleSaveFootprint / _afterSave / _notifySavedThenClose / _clearCloseTimer / _closePayload`；保存成功后 800ms 自动关闭；保存中屏蔽关闭；组件销毁清定时器；相册提示改用独立文案常量；引入 `commitFootprint` |
| `miniprogram/components/polaroid-modal/polaroid-modal.wxml` | 新建模式底部：`收入成长足迹并关闭` → `保存并关闭`，改绑 `handleSaveFootprint`；保存中主按钮禁用（`savingPoster \|\| saving`）与文案 `保存中…` |
| `miniprogram/components/polaroid-modal/polaroid-modal.wxss` | 新增 `.close-text-btn.is-saving`（保存中弱化） |
| `miniprogram/utils/footprint-commit.js` | `MESSAGES` 由 5 条技术型文案收敛为 `保存中… / 保存成功！ / 保存失败，请重试`；服务端失败统一按失败播报 |
| `miniprogram/pages/index/index.js` | `handleClosePolaroid` 识别 `detail.saved === true`：只收弹层，不二次落库；未保存直接关闭仍走原落库流程 |
| `miniprogram/pages/vault/vault.js` | 同上（活动宝库入口） |
| `miniprogram/tests/device-experience-fixes.test.cjs` | 5 条落库提示断言更新到新文案（语义不变：本地失败不得谎报成功、服务端失败不得报成功） |
| `miniprogram/tests/polaroid-view-readonly.test.cjs` | 按钮文案与禁用态断言同步 |
| `miniprogram/tests/polaroid-save-autoclose.test.cjs` | 新增，15 个用例覆盖 9 条验收点 |

未改动：后端、admin、数据库、数据结构、价格/商品、支付回调、会员、邀请、`FORMAL_GOODS_ON_SALE`。

---

## 二、保存状态判断逻辑

判定源唯一：`utils/footprint-commit.js` 返回的 `{ local, cloud }` 双状态，不做任何本地猜测。

```js
function isRecordSaved(result) {
  return !!result && result.local === 'ok' && result.cloud !== 'failed';
}
```

| local | cloud | 判定 | 提示 | 弹层 |
|---|---|---|---|---|
| ok | synced | 成功 | 保存成功！ | 800ms 后自动关闭 |
| ok | skipped（游客 / 接口未启用 / 登录服务不可用） | 成功 | 保存成功！ | 800ms 后自动关闭 |
| ok | failed（服务端 5xx / 网络失败） | **失败** | 保存失败，请重试 | 保留，可重试 |
| fail | none（本地写失败） | **失败** | 保存失败，请重试 | 保留，可重试 |

- `local=ok / cloud=failed` 明确按失败处理，不会因为本地缓存写成功就报「保存成功！」。
- 服务端同步没有被取消：只是把 `silent: true` 传给 `commitFootprint`，由组件统一播报一次，避免 loading 与 toast 互相覆盖。
- 相册（`handleSavePoster`）与成长记录是两条独立链路：相册成功/失败都不落库、不关闭弹层。

防重复与竞态：
- `_saving` 挡住连点，保存中 `handleClose` 直接 return（避免关闭与落库抢同一弹层）。
- `_saved` 记录「已存好」，展示窗口内即使手动关闭，事件体仍带 `saved: true`，父页面不会再落库。
- `_closed` 保证一次打开只关一次；自动关闭定时器只排一个，重开/销毁时清掉。

---

## 三、提示文案变化

| 场景 | 旧 | 新 |
|---|---|---|
| 正在保存 | 正在同步云端… / 生成打卡海报中... | 保存中… |
| 成长记录完整保存成功 | 已存入成长足迹并同步云端 | 保存成功！ |
| 成长记录保存失败 | 本地保存失败，请重试 / 已存本机，云端未同步 | 保存失败，请重试 |
| 单独保存到相册成功 | 已保存到相册 | 已保存到相册（保留） |
| 单独保存到相册失败 | 画布初始化失败 / 图片未保存到相册 / 生成图片失败 | 保存到相册失败，请重试 |

已清除的技术表达：保存到成长足迹、保存到云端服务、云端同步成功/失败、本地保存成功+云端保存失败、正在同步云端、落库。相册权限引导弹窗（`请允许保存到相册以分享到朋友圈`）保留原文，属授权说明不是保存结果。

---

## 四、自动关闭验证

用例（`polaroid-save-autoclose.test.cjs`，用受控定时器精确验证 800ms）：

1. 保存中 → loading `保存中…`、`saving=true`、事件 0 个；返回后才播报、才排定时器；定时器 `ms === 800`。
2. flush 后恰好 1 次 `close`，`detail.saved=true`、`detail.auto=true`（父页面据此免二次落库）。
3. 重复 flush + 遮罩点击 + 点 × 再触发 → 事件仍 1 次。
4. 800ms 内手动点 × → 只 1 次事件、`auto` 未置位、`saved=true`，定时器到点自己返回。
5. 展示窗口内重复点保存 → 不再发起第二次落库。
6. 服务端失败 / 本地失败 → 0 次关闭、0 个待执行定时器、照片与心情原样保留、`saving` 复位可再点。
7. 失败后重试成功 → 落库 2 次、只关闭 1 次。
8. 相册失败 → 只播 `保存到相册失败，请重试`，0 落库、0 关闭。

真机表现：点击「保存并关闭」→ 出现 `保存中…`（mask 遮罩，无法误触）→ 成功后 `保存成功！` 停留约 0.8s → 弹层自动收起，回到进入前的页面（首页 / 活动宝库），不需要再点右上角 ×。

---

## 五、测试结果

| 项目 | 结果 |
|---|---|
| 小程序测试 `node --test miniprogram/tests/*.test.cjs` | **77 / 77 通过**（原 63 + 新增 14，另 1 条并入原文件） |
| 新增用例文件 | `polaroid-save-autoclose.test.cjs` 15 例全过 |
| JS 语法 `node --check` | `polaroid-modal.js` / `footprint-commit.js` / `index.js` / `vault.js` 全部通过 |
| 开发者工具原生编译 | 通过，无 WXML/WXSS/JS 错误，正式 AppID `wx27a93e0e6462e693`，包体 **228118 B（222.8 KB）** |
| 体验版二维码 | `tmp/devtools_preview/qr_saveclose_20261116.png`（实际为 JPEG 470×470，同名 .jpg 可直接扫） |

历史基线无新增失败；上一任务（会员文案、只读按钮移除）用例全部仍绿。

---

## 六、两种模式互不影响

- 新建模式：选图（`handleChoosePhoto`）、相册保存（`handleSavePoster` + `wx.saveImageToPhotosAlbum`）、心情选择、`savingPoster` 禁用态、`bottom-actions` 样式全部保留；只是把「保存」入口从「立即关闭再落库」改成「先落库、成功再自动关」。
- 只读模式：底部仍无保存/关闭按钮，右上角 × 走 `handleClose`，多图 swiper + ‹ › + 计数保留；`handleSaveFootprint` 首行对 `mode === 'view'` 直接 return，即使被误调也不会落库。

---

## 七、遗留（未处理，需授权）

1. `pages/calendar/calendar.js:127` 列表同步失败提示仍为 `云端记录同步失败`；`pages/profile/profile.js:356` 为 `昵称已存本地，云端同步失败` —— 属足迹列表同步与昵称同步，不在本次「保存过程提示」范围，且改动涉及其他模块，未动。
2. `backend/src/routes/public/orders.ts:48` 服务端下发的权益文案仍含「已上架主题」（上一任务已记录，改它需部署）。

---

## 八、边界确认

未部署、未改生产库、未改数据结构、未取消服务端同步、未支付、未发放会员、未改会员/邀请/商品逻辑、未覆盖前两轮未提交改动（`vault.wxml` 徽标、会员文案、只读按钮移除均原样保留）。本轮改动未提交 Git。
