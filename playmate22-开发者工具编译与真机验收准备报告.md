# 玩伴日历｜微信开发者工具编译与真机验收准备报告

执行时间：2026-11-16 15:48–15:58
执行范围：开发者工具编译、预览准备、逐项验收预检（未部署、未改库、未支付）

---

## 1. 执行前检查（全部通过）

| 检查项 | 结果 |
|---|---|
| 当前分支 | `integration/feature-complete-2026-11-16` ✅ |
| 当前 HEAD | `c5f6ae6a168df8f4995fe23a427fbca468537251` ✅ 与指定提交一致 |
| 是否切回 main | 否，main 仍停在 `be92ab2` ✅ |
| 工作区（开始时） | 干净，`git status` 空 ✅ |
| 整合代码是否被改动 | 未做任何修改，未重新提交 ✅ |

⚠️ 执行过程中（15:53）检测到一处**非本次操作产生**的工作区改动，已保留原样、未回滚未提交：
`miniprogram/pages/vault/vault.wxml:20` → `✓ 已选择` 变成 `✓`（1 行 1 字符，纯文案）。请确认是否您本人编辑。

---

## 2. 微信开发者工具识别 AppID

```
$ cli islogin            → {"login":true}
$ cli preview --project … → ✔ Using AppID: wx27a93e0e6462e693
```

开发者工具**已登录**，使用的是 `project.config.json` 中的正式 AppID `wx27a93e0e6462e693`，未更换、未降级为测试号。

---

## 3. 原生编译结果：通过

```
- Fetching AppID () permissions
✔ Using AppID: wx27a93e0e6462e693
- Preview
✔ preview
┌─────────┬────────────┬─────────────┐
│ TOTAL   │ '220.5 KB' │ 225826 Byte │
└─────────┴────────────┴─────────────┘
```

- WXML / WXSS / JS 编译错误：**0**（编译失败会直接中断 preview，此处已通过）
- 页面四件套齐全：5 个页面（index / vault / calendar / profile / membership）全部存在，页面 JSON 全部可解析
- `@import` 未解析：0
- 未发现指向不存在文件的资源引用；`activity-cover.js` 中的 `/assets/activities/xxx.png` 是 JSDoc 注释示例，非真实引用
- 分包：**无分包**，单包结构；主包 220.5 KB（限制 2 MB，余量充足）
- 体积构成（源码 2174.6 KB → 压缩 220.5 KB）：assets 1679.5 KB、data 242.2 KB、pages 126.7 KB、utils 76.1 KB、components 43.3 KB
- `packOptions.ignore` 已生效：`assets/activities`（19.0 MB）、`tests`、`*.bak`、`*.orig` 全部不入包

### 远程图片与域名
- 代码内远程域名只有 1 个：`https://api.wanmate.cn`（API + 静态图同域）
- `config/env.js`：`API_TARGET='prod'`、`PROD_READY=true`、`ASSET_BASE_URL='https://api.wanmate.cn'`
- 实测 4 个接口/资源全部 200：`/api/public/activities`（71 ms）、`/api/public/membership/products`（68 ms）、5 张活动封面 `image/png`
- 微信后台「request 合法域名」是否包含该域，CLI 无法读取，需您在后台页面确认（代码侧注释记录为 2026-11-15 已添加）

---

## 4. 体验版二维码：已生成

- 文件：`tmp/devtools_preview/qr_20261116.png`（另存一份 `.jpg`，工具实际输出为 JPEG 编码 470×470，可直接扫码）
- 扫码即进入**开发版**（envVersion=develop），但因 `API_TARGET='prod'` 固定走生产 API，真机联调数据与线上一致
- 二维码内容对应工作区 15:49 的干净状态（= c5f6ae6）；15:53 那处 `vault.wxml` 文案改动未包含在内

---

## 5. 真机验收结果（逐项）

说明：本机无法代扫二维码上真机，故采用两级预检 —— **接口层**（真实请求生产 API）+ **代码层**（渲染分支/事件绑定逐行核对）。标「待真机」的项需要您在手机上点一遍确认视觉与手感。

### 5.1 首页和活动

| 验收项 | 预检结果 | 依据 |
|---|---|---|
| 今日推荐正常加载 | ✅ 接口层通过 | `/api/public/activities` 200，返回 12 条；index.js 有 `backupActivities` 兜底分支 |
| 活动封面正常显示 | ⚠️ 部分通过 | 12 条中 5 条有 `coverImage` 且全部 200 image/png；**7 条无封面**，走中性占位 |
| 活动分类标签完整 | ✅ 代码层通过 | index.wxml:35-38 渲染 `category` + 固定「亲子互动」+ `⏱ duration` 三枚 tag-pill |
| 图片加载失败兜底 | ✅ 代码层通过 | index.wxml:25/70、vault.wxml:73 均绑定 `binderror="handleCoverError"` |
| 活动详情正常打开 | ⏳ 待真机 | 详情为 `activity-modal` 组件弹层，由卡片点击触发，逻辑已编译通过 |

### 5.2 成长足迹

| 验收项 | 预检结果 | 依据 |
|---|---|---|
| 新用户空状态正确 | ✅ 代码层通过 | calendar.wxml 三分支：有数据列表 / `allRecords.length===0` 首屏空态（「第一次陪玩记录，还没开始哦」+ 去今日推荐）/ 单日空态原文案 |
| 真实足迹正常展示 | ⏳ 待真机 | 本地 Storage + 服务端 merge 逻辑已通过单元测试（47/47） |
| 不再自动注入演示足迹 | ✅ 通过 | storage.js 中 `DEFAULT_SEEDS` / `seed-1` / `seed-2` / `getTodayString` 出现次数均为 **0** |
| 拍立得选图后弹层不关闭 | ✅ 代码层通过 | `wx.chooseMedia` 回调只更新 `customPhoto`，不触发 close；`mode==='view'` 直接 return 不进选图 |
| 保存成功与云端失败区分 | ✅ 代码层通过 | footprint-commit 四条独立文案：本地失败 / 仅存本机 / 已同步 / 云端未同步 |
| 查看历史不可误触换图 | ✅ 代码层通过 | polaroid-modal.js:298 `if (this.data.mode === 'view') return;` 在 `chooseMedia` 之前拦截 |
| 多图预览切换 | ✅ 代码层通过 | swiper `bindchange` → `currentIndex`，`_goTo(±1)` 前后翻页 |

### 5.3 邀请好友

| 验收项 | 预检结果 | 依据 |
|---|---|---|
| 邀请入口正常显示 | ⏳ 待真机 | profile 页四宫格（已邀请/进行中/已完成/本月 x/3） |
| 分享标题与路径正确 | ✅ 代码层通过 | 「不知道在家陪娃玩什么？送你 7 天玩伴会员，一起解锁适龄玩法」→ `/pages/profile/profile?inviteCode=xxx` |
| 分享参数含邀请编码 | ✅ 代码层通过 | `code ? '?inviteCode=' + code : ''`，不含宝宝昵称等隐私字段 |
| 新用户绑定邀请人 | ⏳ 待真机 | 后端 `lockInviterRow` + 双边幂等已通过单测，需真实新账号走一遍 |
| 邀请进度正确显示 | ⏳ 待真机 | 数据来自 `/api/public/invite`（GET，只读） |
| 双方各得 7 天文案明确 | ✅ 代码层通过 | profile.js 中「7 天」出现 5 处，`inviteStatusText` 已改双方语义 |
| 不发放生产会员 | ✅ 遵守 | 本轮未触发任何邀请绑定/核销/发奖 |

### 5.4 会员与支付

| 验收项 | 预检结果 | 依据 |
|---|---|---|
| 会员页正常打开 | ⏳ 待真机 | 编译通过；wxml 分支完整 |
| 会员权益说明正常 | ✅ 接口层通过 | 接口下发 4 条 benefits（解锁全部会员活动/主题、新增自动解锁、有效期顺延） |
| 正式商品销售开关保持关闭 | ✅ **确认关闭** | `backend/src/lib/products.ts:54 FORMAL_GOODS_ON_SALE = false`；接口 `products: []` 印证；页面渲染「会员购买暂未开放，敬请期待」 |
| 未执行真实支付/发权益 | ✅ 遵守 | 无下单、无 `requestVirtualPayment`、无核销 |

注：接口同时返回 `paymentReady: true`，表示支付通道配置本身可用；因正式商品未上架，`products` 为空，用户看不到任何可买商品 —— 与「开关关闭」一致。

---

## 6. 未通过 / 风险项（需您决策，本轮未修）

**A. 生产库活动只有 12 条（本地数据 52 条）—— 提审内容风险（最高优先）**
`/api/public/activities` 返回 `total: 12`，第 2 页为空。首页「今日推荐」和活动宝库内容量只有预期的 23%。
原因在数据侧（数据库活动表只落了 12 行），不是代码/编译问题。补数据需要授权操作生产库，本轮禁止，故只记录。
复现：`curl -s https://api.wanmate.cn/api/public/activities | python3 -m json.tool` 看 `total`。

**B. 12 条活动中 7 条无封面**
act-07/09/11/12/13/16/18 的 `coverImage` 为 `null`，真机上显示中性占位。属已知待办（占位图专项），不影响编译。
复现：同上接口，看 `coverImage` 字段。

**C. 模拟器自动化巡检不可用（工具版本问题，非代码问题）**
`miniprogram-automator@0.13.0`（npm 最新版）与本机开发者工具协议不匹配，连接成功后调用页面 API 报
`Cannot read properties of undefined (reading 'getCurrentPagesByDomain')`。
因此第 5 节无法提供模拟器截图，全部结论来自接口层 + 代码层预检。真机清单必须由人工在手机上过。

**D. 15:53 出现一处非本次操作的改动**
`miniprogram/pages/vault/vault.wxml` 徽标文案 `✓ 已选择` → `✓`。已原样保留，未回滚、未提交。若确认非您所改，需要单独确认后处理。

**E. 合法域名无法从 CLI 校验**
微信后台「request 合法域名」需您登录 mp.weixin.qq.com 确认包含 `https://api.wanmate.cn`（图片为同域，`<image>` 不额外校验）。

**F. 真机测试前的必做动作（重要，否则会污染云端数据）**
打开开发者工具后**先清 Storage**，再进成长足迹页。`calendar.js` 的 `onShow` 会调用 `migrateLocalFootprints`，若 Storage 里还残留 seed-1/seed-2，会被重新上传到生产库（seed-2 上次就是这么回来的）。
操作：工具 → 调试器 → Storage → 清空 `pm_footprints*` 相关键 → 再切到成长足迹。本轮我全程未打开成长足迹页。

---

## 7. 代码修改说明

**未修改任何被 Git 跟踪的文件。** 本轮只做编译、预览、只读接口校验与只读代码核对。

本次新增的非跟踪产物（`tmp/` 已在 `.gitignore`，不入库）：
- `tmp/devtools_preview/qr_20261116.png|.jpg` — 体验版二维码
- `tmp/devtools_preview/info_20261116.json` — 工具返回体积信息
- `tmp/devtools_preview/verify.cjs` — 只读巡检脚本（因协议不兼容未跑通）
- `tmp/devtools_preview/auto.log` — 自动化端口日志

> `miniprogram/pages/vault/vault.wxml` 的那 1 行改动不是本报告操作产生，见第 6 节 D。

---

## 8. 结论

- 整合版本 `c5f6ae6` 在正式 AppID 下**原生编译通过，无编译错误**，包体 220.5 KB
- 体验版二维码已生成，可直接扫码真机验收
- 会员商品开关确认仍为关闭，未触碰支付与会员发放
- 真机清单 22 项中：代码/接口层确认通过 14 项，需真机确认 8 项，数据层缺口 2 项（活动 12 条、7 条无封面）
- 本轮**未部署、未重启服务、未改生产库、未支付**

已暂停，等待下一步授权。
