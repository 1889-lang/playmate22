# 玩伴日历｜会员购买弹窗改造及正式商品上线准备 · 交付报告

日期：2026-11-17 15:30 · 分支：`integration/feature-complete-2026-11-16` @ c5f6ae6（未提交）

## 一、修改文件及功能（已完成）

### 新增

| 文件                                                                   | 说明                                            |
| -------------------------------------------------------------------- | --------------------------------------------- |
| `miniprogram/components/vip-modal/`（js/json/wxml/wxss/vip-body.wxml） | 统一会员购买底部半屏弹窗组件；支持 `inline` 模式（独立会员页复用同一份购买逻辑） |
| `miniprogram/tests/vip-modal.test.cjs`                               | 组件测试 13 条                                     |

### 修改

| 文件                                           | 说明                                                                                                               |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `components/activity-modal/`（js/wxml/wxss）   | 锁定态新增「开通会员解锁」按钮 → `unlock` 事件（文案改为"开通会员即可解锁全部会员活动与专属玩法"）                                                         |
| `pages/index/index.{js,wxml,json}`           | 今日推荐会员锁定玩法 → `bind:unlock` 关闭详情弹层、唤起 vip-modal；购买成功自动关闭后重载原活动详情                                                  |
| `pages/vault/vault.{js,wxml,json}`           | 活动宝库同上                                                                                                           |
| `pages/profile/profile.{js,wxml,json}`       | 会员中心「开通会员/续费」入口由跳转独立页改为唤起统一弹窗（`openMembership` → `isVipModalOpen`）；purchased 后 `refreshMembership()` 同步入口文案与剩余天数 |
| `pages/membership/membership.{js,wxml,json}` | 独立会员页保留兼容路径（app.json 未动），页内购买区改为内嵌 `vip-modal inline` 模式，页 JS 从 189 行精简到 69 行（购买逻辑不再重复维护）                        |
| `backend/src/routes/public/orders.ts`        | benefits 删除过期文案「会员期间解锁全部已上架主题」、「会员购买后有效期自动顺延」→「购买后有效期自动顺延」。**仅本地源码，未部署生产**（见第四节）                                 |
| `tests/member-entry-copy.test.cjs`           | 用例 6/7 按新行为更新（入口打开弹窗、购买统一复用组件）                                                                                   |

### 弹窗组件行为要点

- 默认选中**月卡**，可切换周/月/年；服务端顺序 + 前端稳定排序双保险（周→月→年）
- 主按钮「立即开通 · ¥xx」（价格随选中联动）；年卡角标「超值省心」+「约¥0.35/天」
- 商品优先读 `/api/public/membership/products`；**接口异常时仅静态兜底展示 UI，`paymentReady=false` 时购买按钮提示"支付功能尚未开通"且绝不发起下单**（测试用例 4 专门断言 `orderRequests=0`），不存在静态数据绕过后端创建订单的路径
- 权益固定三项：会员期间解锁全部会员活动 / 后续新增会员活动自动解锁 / 购买后有效期自动顺延（无"已上架主题"、无重复顺延提示）
- 底部合规说明：「到期后已记录的足迹与档案永久保留 · 支付由微信小程序虚拟支付完成，不提供任何自动续费」
- 支付防连点：`paying` 期间按钮禁点、遮罩关闭也拦截（测试用例 7/13）；复用 `utils/pay-api.purchase` 全流程（下单→签名透传→轮询查单），未重新实现支付
- 支付成功后**先重新请求服务端会员状态**，`granted=true` 才提示"会员已开通"并触发 `purchased` → 弹窗模式 1200ms 自动关闭（inline 不自动关）；轮询未确认时提示"支付结果确认中"（info，非 error），**不提前显示成功**（测试用例 5/6）
- 内部测试商品区块仅当服务端 `isTestBuyer=true` 时渲染（测试用例 9/10 验证白名单/普通账号两端表现）
- 清理：`detached` 清自动关闭定时器；无全局事件监听；`padding-bottom: env(safe-area-inset-bottom)` 适配
- 测试中发现并修复 2 个真实缺陷：①`setData` 前读旧 data 导致主按钮价格显示为空（真机同样会触发）；②轮询"确认中"被误标为 error 红色警示

## 二、三款正式商品与微信后台配置核对

| 商品        | 后端 products.ts       | 微信后台          | 结论         |
| --------- | -------------------- | ------------- | ---------- |
| vip_week  | ¥9.9（990 分）/ 7 天     | **无法核实是否已发布** | 价格与任务书一致 ✓ |
| vip_month | ¥25.9（2590 分）/ 30 天  | 同上            | ✓          |
| vip_year  | ¥128（12800 分）/ 365 天 | 同上            | ✓          |

- 后端与小程序测试桩、价格文案三方一致；`listOnSaleProducts` 顺序即周月年 ✓
- **微信商户后台「虚拟支付→道具管理」中三款正式道具是否已发布：无访问通道，无法核实。** 代码注释（products.ts:42-53，成文于 11-15 前后）明确记载"当前仅发布了 vip_test_1d，三款正式道具尚未发布，发布后只改 FORMAL_GOODS_ON_SALE 一行即可"；此后没有任何记录表明已完成发布。**此项需要你在微信后台人工确认**

## 三、1 元测试商品已验证的支付环节及证据（完整）

生产库 `purchases` 表（只读查询，2026-11-16）：

```
PM20261116032801F795066A  vip_test_1d  体验会员（测试）
amount=1.00  status=paid  pay_channel=wxpay  vip_days=1
paid_at=2026-11-16 03:28:57  grant_state=success  granted_at=03:28:58.891
```

覆盖环节：**下单（POST /orders，服务端定价 100 分）→ 真实扣款（status=paid，wxpay 通道）→ 支付结果确认（paid_at 回写）→ 订单状态更新 → 权益发放（grant_state=success，1.9 秒内到账）**。另有 2 条 created 未支付订单（用户未完成支付，无影响）。签名（paySig/signature）、signData 原样透传由 226 条后端测试 + 80 条小程序测试覆盖（含 -15006 键序回归用例）。

## 四、FORMAL_GOODS_ON_SALE：保持 false（**被阻断，未修改**）

当前值：生产 `/opt/playmate22/backend/{src,dist}/lib/products.*` 均为 `false`（只读核实）；本地源码亦未改动该行。

**阻断项（满足后才可打开）：**

1. **微信后台三款正式道具（vip_week/vip_month/vip_year）发布状态无法核实**——需你在微信商户后台「虚拟支付→道具管理」确认三款道具已按上述 ID/价格创建并处于"发布"状态（未发布时打开开关必然全量报 -15010「商品尚未发布」）。这是唯一硬阻断。
2. 开关是**代码常量**（products.ts:54），不在 .env 中——打开后需重新构建生产 dist 并重启生产后端（约数秒中断），执行前需你单独授权部署时机。
3. 打开的同时是否顺带部署 orders.ts 权益文案变更，需要你决定（文案已在前端组件侧兜底修正，不部署也不影响弹窗展示）。

**已满足的条件（供对照）：** 后端商品配置正确可售 ✓；1 元测试支付全链路证据完整 ✓；生产虚拟支付配置齐全 ✓（.env 中 `WECHAT_APP_ID/WECHAT_APP_SECRET/WECHAT_VPAY_OFFER_ID/WECHAT_VPAY_APP_KEY/WECHAT_VPAY_APP_KEY_SANDBOX/WECHAT_VPAY_ENV/WECHAT_VPAY_TEST_USER_IDS` 7 键全部存在，键名核对、未读取值；`/api/public/membership/products` 返回 `paymentReady=true`）；生产健康 `env=production, database=up` ✓；下单/发放逻辑无代码级阻断（1 元商品已实证同一链路）✓。

## 五、编译与测试结果

- 小程序全量测试 **80/80 通过**（含新增 vip-modal 13 条：默认月卡/排序/价格联动/兜底不下单/granted 判定/确认中提示/防连点/取消/白名单入口/inline 不自动关/unlock 事件/支付中禁关）
- 开发者工具 CLI preview 编译**通过**，包体 237430B（新增组件 +9.5KB），无 WXML/JS 错误；二维码 `qr_vip_modal_20261117.png`
- 后端 `tsc --noEmit` 通过、构建通过、全量测试 **226/226 通过**

## 六、边界确认

- 未修改正式商品价格与会员时长；未动 FORMAL_GOODS_ON_SALE 任何值（本地/生产）
- 未创建真实订单、未扣款、未生成/核销兑换码、未发放权益、未操作生产业务数据（仅只读 SELECT purchases 与键名 grep）
- 未修改生产后端/配置/微信后台；未提交 Git、未推送、未部署（orders.ts 文案仅本地）
- 未输出任何密钥/Token/完整兑换码；13001 隧道与 dev 环境未动

## 七、备份

`/Users/dubailing/WorkBuddy/2026-11-06-14-44-59/.workbuddy/backup/vip-modal-20261117/`（本轮 17 个改动文件改前版本）

## 八、待你决定的事项

1. 微信后台确认三款正式道具已发布 → 授权后改 `products.ts:54` 为 true + 构建部署 + 重启生产后端
2. orders.ts 权益文案是否随下次部署同步上线
3. 本轮及此前多轮累计的未提交改动何时 commit
