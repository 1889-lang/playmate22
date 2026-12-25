# 测试兑换码前置环境核验（只读）

核验时间：2026-11-17 13:12（GMT+8）
核验范围：`/Users/dubailing/Documents/playmate22`（分支 `integration/feature-complete-2026-11-16`，含本地未提交改动）
性质：**纯只读**。未修改任何代码/配置，未调用兑换接口，未使用/生成/核销任何兑换码，未连接 playmate22_test，未读取任何凭据。

---

## 一、小程序当前请求环境（结论明确）

配置文件：`miniprogram/config/env.js`

| 项 | 值 | 位置 |
|---|---|---|
| `API_TARGET` | **`'prod'`**（显式开关，优先级最高） | env.js:31 |
| `BASE_URL` | **`https://api.wanmate.cn`**（生产） | env.js:57-60，因 API_TARGET='prod' 且 PROD_READY=true |
| `ASSET_BASE_URL` | `https://api.wanmate.cn`（硬编码，不受 API_TARGET 影响） | env.js:38 |
| `PROD_READY` | `true` | env.js:41 |

**结论：小程序当前所有 API 请求（含兑换码）一律指向生产环境 `https://api.wanmate.cn`，与 playmate22_dev 测试环境（服务器 3001 端口）完全无关。按当前配置提交测试兑换码，请求会打到生产库。**

本地端口实测（lsof，只读查询）：
- `3999`（env.js 约定的本地隧道端口）：**无监听**，隧道未启动
- `13001`（→ 服务器 3001 dev 后端的隧道）：**在监听**（ssh PID 68842）
- `3000`（昨日本地旧后端）：仍在监听（node PID 57269）

即：即使把 `API_TARGET` 切到 `'local'`，按现状也会打到 `127.0.0.1:3999`——该端口当前无隧道，请求全部失败。现有隧道 13001 的端口与 `DEV_BASE_URL`（3999）不一致，**配置与隧道尚未对齐**。

## 二、兑换接口完整调用链（已核实）

```
profile.js openRedeemModal()                    入口：wx.showModal 可编辑输入框（pages/profile/profile.js:465）
  → 输入 trim，空值本地拦截「请输入有效的兑换码」
  → redeem-api.js redeem(code)                  POST，data={code}，retry:0（utils/redeem-api.js:39）
    → user-request()（utils/user-request.js）   自动附加登录态（wx.login 换 token），401 触发静默重登
      → request()（utils/request.js:131-139）   url = BASE_URL + '/api/public/redeem'，超时 8000ms
        → 最终请求：POST https://api.wanmate.cn/api/public/redeem（当前配置）
  → 响应处理（redeem-api.js:52-73）
      成功：校验 body.days 为正数且 afterExpireAt 存在，否则判「兑换返回数据异常」；
            返回 { ok:true, days, beforeExpireAt, afterExpireAt }
      失败：error.type==='http' 时按服务端 body.code 映射文案（格式/不存在/已使用/已停用/登录过期），
            绝不伪造成功
  → profile.js:482-509
      失败 → wx.showModal 展示服务端语义文案
      成功 → this.refreshMembership()（服务端刷新，见第三节）+ 成功弹窗「+N 天」
```

后端路由挂载已确认：`backend/src/routes/index.ts:45` 将 `publicRedeemRoutes` 注册在 `/api/public` 前缀，与前端路径一致。

## 三、会员状态刷新链路（服务端为准，非本地缓存）

`profile.js:497` 兑换成功后调用 `refreshMembership()`（profile.js:443-463）：
1. `payApi.fetchMembershipStatus()` → **GET `/api/public/membership/status`**（pay-api.js:74-75，需登录）——兑换成功后确实重新请求服务端，不是只改本地缓存。
2. 仅当服务端返回 `hasMembership === true` 时：更新界面（剩余天数、入口三态文案），并把 `expiresAt` 写入本地缓存 `pm_member_expiry_at`。
3. 本地缓存 `pm_member_expiry_at` 只用于「曾开通」的展示判断（过期态文案），**不参与「当前是否是会员」的判定**（profile.js:17-19 注释明确）。
4. 请求失败时保持上一次展示，不臆测状态。

结论：刷新链路正确，以服务端为唯一事实来源。

## 四、生产/测试地址混用排查

逐项核实（排除 tests 目录）：
- API 地址只出自 `config/env.js` 一处（`DEV_BASE_URL` / `PROD_BASE_URL`），全代码库无第二处硬编码 API 基址。**不存在多处散落的地址混用。**
- **存在的两种「混用」（均为已知设计，需知悉）**：
  1. `ASSET_BASE_URL` 硬编码 `https://api.wanmate.cn`：即使 API 切到本地/测试环境，活动封面、详情图仍从生产服务器拉取。这是 D10 方案 A 的既定设计，不是缺陷。
  2. `API_TARGET` 当前为 `'prod'`，但代码同时保留了 `'local'`（3999 隧道）路径——属于联调切换开关，非混用，但**当前 3999 无隧道，切过去会全挂**。
- 未发现任何指向 `127.0.0.1:3001`、`13001` 或 playmate22_dev 的代码路径。dev 环境目前只能通过管理后台（admin 5173）触达，小程序端没有任何入口。

## 五、微信开发者工具项目配置（只读，未改任何配置）

`project.config.json`（根目录）：
- appid：`wx27a93e0e6462e693`，compileType: miniprogram，libVersion: 2.32.3
- **`setting.urlCheck: false`**（两处配置文件均如此，含 project.private.config.json）→ 开发者工具内不校验 request 合法域名，**`http://127.0.0.1:*` 可直接请求**，这是联调 dev 环境的必要条件，已具备。
- 真机预览/调试：urlCheck=false 的「不校验合法域名」在真机调试模式下同样生效（需勾选调试选项）；体验版/正式版则必须走合法域名（`https://api.wanmate.cn` 已在微信后台，见 env.js:17 注释，本次未核实微信后台实际状态）。

## 六、服务端兑换接口的拒绝与幂等逻辑（代码级核实）

`backend/src/routes/public/redeem.ts` + `backend/src/lib/redeem.ts` + `redeem-data.ts`：

| 场景 | 服务端行为 |
|---|---|
| 无效码（格式不符） | `REDEEM_CODE_INVALID` 400（正则 `^PM(-?[A-HJ-KM-NP-Z2-9]{4}){3}$`，大小写不敏感、可省略连字符） |
| 不存在的码 | `REDEEM_CODE_NOT_FOUND` 404 |
| 已使用码 | `consume` 条件更新（`WHERE status='active'`）原子抢占失败 → `REDEEM_CODE_USED` 409，**并发下只有一人成功** |
| 已停用码 | `REDEEM_CODE_DISABLED` 409（快路径先行判断） |
| 未登录 | `preHandler: authenticateUser` 拦截；身份只取 JWT sub，不接受请求体用户 ID |

**权益只发放一次的双保险**（已核实）：
1. `consume`：`UPDATE redeem_codes SET status='used' WHERE code=? AND status='active'`——原子抢占，affected=1 才继续。
2. `vip_grant_logs` 唯一索引 `(related_record_id, user_id)`（迁移 20261112150000，related_record_id = `redeem:<CODE>`）——同一码对同一用户不可能重复入账。
3. 发放走 `grantVipMembership(source='redeem')`，与码抢占在同一事务：发放失败整体回滚，码回到 active 可重试，不会出现「码烧了没到账」。

**需要如实指出的一点**：`redeem_codes` 表结构（redeem-data.ts + 生成逻辑）只有 `active/used/disabled` 三态，**没有「码过期时间」字段**。所谓「有效期 1 天」当前只能理解为「兑换后获得 1 天会员时长」（days=1），而不是「码本身 1 天后失效」。若本次生成的测试码是 days=1，兑换后的会员有效期只有 1 天，请知悉。

## 七、测试环境可用性结论

| 检查项 | 状态 |
|---|---|
| 小程序端连接 dev 环境的能力 | ❌ **当前不可达**：API_TARGET='prod'，请求全走生产 |
| 隧道 | ⚠️ 13001→服务器3001 在线，但小程序约定的 3999 端口无隧道 |
| 开发者工具放行条件 | ✅ urlCheck=false 已配置，本地 http 地址可请求 |
| 兑换调用链 | ✅ 前后端路径/参数/响应约定一致 |
| 会员状态服务端刷新 | ✅ 正确 |
| 服务端拒绝与幂等 | ✅ 三类错误码 + 双保险齐全 |
| playmate22_dev 数据库 | 本次未连接、未查询（遵守边界），dev 后端状态以 v4 执行报告为准 |

## 八、下一步最小修改范围（待授权，本次未做任何改动）

若要让小程序连上 playmate22_dev 兑换测试码，**最小改动只有 `miniprogram/config/env.js` 两行**：
1. `API_TARGET: 'prod' → 'local'`（env.js:31）
2. `DEV_BASE_URL: 'http://127.0.0.1:3999' → 'http://127.0.0.1:13001'`（env.js:20，直接复用现有隧道；或另开一条 3999→3001 隧道而不改代码）

**重要提醒**：此改动会让小程序**所有**接口（登录、活动、足迹、兑换）都走 dev 环境；开发者工具/真机调试的登录用户会落到 dev 库（当前 dev 库 users 表为空，需在 dev 环境重新登录注册）。测完后须把 `API_TARGET` 改回 `'prod'` 才能恢复生产行为。测试完毕后是否新增「测完自动恢复」机制，由你决定。

另请知悉两个非阻塞事实：
- 本地 3000 端口旧后端（node PID 57269）仍在运行，与本次核验无关。
- `miniprogram/data/XXQGqGx8` 是一个疑似误生成的杂散文件（内容为 activities.js 片段变体），不影响运行，可择机清理（本次未动）。
