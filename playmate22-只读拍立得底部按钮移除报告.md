# 玩伴日历｜成长足迹只读拍立得移除底部操作按钮报告

分支：`integration/feature-complete-2026-11-16`　基准提交：`c5f6ae6`
执行时间：2026-11-16 16:12–16:15　范围：仅 `components/polaroid-modal/` 的只读模式界面

---

## 1. 修改文件

| 文件 | 改动 |
|---|---|
| `miniprogram/components/polaroid-modal/polaroid-modal.wxml` | 删除查看模式分支里的 `<view class="bottom-actions">`（含「保存图片到相册」「关闭」两个元素），原位留注释说明 |
| `miniprogram/components/polaroid-modal/polaroid-modal.js` | 仅改 `handleCancelView` 的注释，说明按钮已移除、方法保留兼容；**无逻辑改动** |
| `miniprogram/tests/polaroid-view-readonly.test.cjs` | **新增**，7 个用例 |

**未改**：`polaroid-modal.wxss`（无需改，见下）、成长足迹页、首页、`utils/`、后端、会员/支付/邀请任何代码、任何数据。

## 2. 具体改动

### 只读（`mode='view'`）分支，删除前
```html
<view class="bottom-actions">
  <button class="primary-save-btn" bindtap="handleSavePoster"><text>保存图片到相册</text></button>
  <view class="close-text-btn" bindtap="handleCancelView"><text>关闭</text></view>
</view>
```
### 删除后
```html
<!-- 只读模式不设底部操作区：关闭走右上角 ×，历史照片无需再次保存到相册 -->
```

### 布局留白处理
底部容器是整块删除，不是隐藏，所以**不会残留空容器**。卡片本身的 `padding: 28rpx 28rpx 30rpx` 仍在，只读弹层底部就是 30rpx 的卡片内边距（与顶部 28rpx 基本对称），不存在多余空白区，故 WXSS 未做改动。

### 保持不变（逐项确认）
- 右上角 `close-icon-btn` + `catchtap="handleClose"` —— 保留，点击触发 `close{mode:'view'}`，且仍受 `_closed` 幂等保护（一次打开只关一次）
- 多图：`<swiper>` + `bindchange="onSwiperChange"` + `photo-nav-prev/next`（`goPrev`/`goNext`）+ 「n/N · 左右滑动」提示 —— 全部保留
- 照片、日期（`polaroid-date`）、活动标题、心情时长徽标、只读 chip —— 全部保留
- 只读约束：`handleChoosePhoto` 第一行 `if (mode === 'view') return;` 未动；查看模式 WXML 本来就没有选图/相机按钮/心情选择区
- 遮罩点击关闭（`handleOverlayTap` 三重防线：只认 `#polaroidOverlay`、1.2s 幽灵点击窗口、生成海报中忽略）—— 未动

## 3. 新建模式（`create`）功能保留情况

**一处未动，全部可用：**

| 功能 | 状态 |
|---|---|
| 选图 / 换图（`handleChoosePhoto` + 相机浮标） | 保留，`bindtap="handleChoosePhoto"` 仍在 |
| 保存图片到相册（`handleSavePoster`，含 `disabled="{{savingPoster}}"`） | 保留，按钮与方法都在 |
| 收入成长足迹并关闭（`handleClose`，回传 `customPhoto/albumSaved/mood`） | 保留 |
| 心情选择（`mood-selection-row`） | 保留 |
| 底部操作容器 `.bottom-actions` / `.primary-save-btn` / `.close-text-btn` 样式 | 保留（新建模式仍在用） |

`handleSavePoster`、`handleCancelView`、`handleChoosePhoto` 等方法一个都没删。

## 4. 测试结果

```
node --test miniprogram/tests/*.test.cjs
# tests 63   # pass 63   # fail 0        （原 56 + 本任务 7）
node --check components/polaroid-modal/polaroid-modal.js  → OK
开发者工具原生编译 → ✔ preview，220.9 KB / 226237 B，无 WXML/WXSS/JS 错误
（体积较上一版 -221 B，与删除的按钮元素相符）
```

新增 7 例覆盖验收要求：

| 用例 | 覆盖 |
|---|---|
| 1 只读底部按钮与容器已移除 | 验收 1（同时断言无 `bottom-actions` 空容器残留） |
| 2 右上角 × 保留并触发关闭（含幂等） | 验收 2 |
| 3 多图左右切换（swiper + goPrev/goNext + 首尾环形） | 验收 3 |
| 4 只读禁止换图（view 下调用 `handleChoosePhoto` 不触发 `chooseMedia`） | 验收 4 |
| 5 新建模式两个按钮、选图、心情、禁用态齐全 | 验收 5 |
| 6 `handleSavePoster` 未被删 + create 关闭回传打卡数据 | 验收 5 |
| 7 样式类保留 + 两个调用点模式正确（成长足迹 `mode="view"`、首页无 view） | 防止改错分支 |

> 说明：本机无法扫码进真机，验收 1–5 的"视觉确认"由 WXML 结构断言 + 组件方法级单测覆盖；真机上还请扫下方二维码实际点一遍。

含本次改动的新二维码：`tmp/devtools_preview/qr_polaroid_20261116.png`

## 5. 边界遵守

未改成长足迹数据与数据库、未删除任何照片或足迹、未改新建拍立得保存逻辑、未动会员/支付/邀请、未部署、未覆盖他人未提交改动（`vault.wxml` 与会员文案修复的改动原样保留）。

已暂停，等下一步安排。
