# 玩伴日历｜playmate22_dev 独立测试数据库方案（v4 最终执行版）

> 状态：**v4 已按审核 3 项修正落实并通过本地反例实测，等待明确回复「执行」。本轮零创建、零迁移、零上传、零配置写入。**
> 审核链：v1 → v2（6 项修正 + 代码差异核对）→ v3（3 项修正）→ v4（本版：host 匹配 / 线上库零访问 / 断言加固）。

---

## 一、已确认核实结论（历版维持）

- MySQL 8.0.46；线上 `/opt/playmate22/backend`（dist 为旧版，不含 c5f6ae6 兑换码管理实现）→ dev 独立构建
- ubuntu 具备 `sudo mysql`（root socket），建库建账号无需搬运任何现有凭据
- `package.json`、`prisma/schema.prisma` 与 c5f6ae6 完全一致；迁移 6 条两侧一致
- `playmate22_test` 含真实业务数据，按生产保护

## 二、【修正 1】MySQL 账号 Host 匹配（已核实）

**核实结论**：服务器 `skip_name_resolve=0`（关闭），`'localhost'` 账号可匹配 127.0.0.1 的 TCP 连接（线上 `playmate22_app@localhost` 与 TCP 127.0.0.1 并存工作即实证）。但按审核要求采用**与连接地址明确匹配**的写法：

```sql
CREATE USER 'playmate22_dev'@'127.0.0.1' IDENTIFIED BY '<openssl rand -hex 32>';
GRANT SELECT,INSERT,UPDATE,DELETE,CREATE,DROP,REFERENCES,INDEX,ALTER
  ON playmate22_dev.* TO 'playmate22_dev'@'127.0.0.1';
FLUSH PRIVILEGES;
```

- 账号 host = `127.0.0.1`，与 `DATABASE_URL` 的 `127.0.0.1:3306` TCP 连接精确匹配
- 权限严格限定 `playmate22_dev.*`，**不授予任何其他数据库权限**（对比线上 app 账号同款最小授权模式）
- 不建 `@localhost`、不建 `@%`，公网来源不可能连上

## 三、【修正 2】线上库零访问承诺（验证步骤已重写）

删除 v3 中的两类动作：
- ~~执行前后读取 `playmate22_test` 九张表聚合计数~~
- ~~用 dev 账号查询 `playmate22_test.users` 验证权限拒绝~~

**替代与保留**：
- ✅ 权限验证改为只查 dev 账号自身：`SHOW GRANTS FOR 'playmate22_dev'@'127.0.0.1'`，确认授权清单仅含 `playmate22_dev.*`
- ✅ 不连接、不查询、不修改 `playmate22_test`；线上服务进程、配置、文件**均不操作**
- ✅ 线上完好性仅以只读方式确认（不构成访问线上库）：`/opt/playmate22/backend` 目录哈希基线前后比对（纯读文件）+ 线上 `/api/health` HTTP 只读探测
- ✅ 断言脚本在结构上阻止误连：URL 解析后严格比对库名/用户名/主机，且 dev 账号对 `playmate22_test` 无权限（这是 MySQL 侧事实，无需连接验证）

## 四、【修正 3】数据库断言脚本（已通过 8 反例 + 2 正例本地实测）

`backend-dev/scripts/assert-dev-db.mjs` 最终版（实测通过）：

```js
// dev 环境数据库断言：任何异常路径必须退出非零，绝不输出密码或完整连接串
const mask = (s) => (s ? s.replace(/\/\/[^@]+@/, '//***:***@') : '');

let u;
try {
  const raw = process.env.DATABASE_URL || '';
  if (!raw.trim()) throw new Error('missing');
  u = new URL(raw); // WHATWG URL：username/password 才会被解析（v4 修正：旧版 url.parse 不会）
  if (!u.protocol || !u.hostname || !u.pathname || u.pathname === '/') throw new Error('incomplete');
} catch {
  console.error('[assert-dev-db] ABORT: DATABASE_URL 缺失或无法解析（' + mask(process.env.DATABASE_URL) + '）');
  process.exit(1);
}

const proto = u.protocol.replace(':', '');
const host = u.hostname;
const user = decodeURIComponent(u.username);
const pass = decodeURIComponent(u.password);
const db = u.pathname.replace(/^\//, '').split('?')[0];

const fail = (m) => { console.error(`[assert-dev-db] ABORT: ${m}`); process.exit(1); };

if (proto !== 'mysql') fail(`协议必须是 mysql，实际 ${proto}`);
if (host !== '127.0.0.1') fail(`hostname 必须 127.0.0.1，实际 ${host}`);
if (user !== 'playmate22_dev') fail(`username 必须是 playmate22_dev，实际 ${user}`);
if (db !== 'playmate22_dev') fail(`database 必须是 playmate22_dev，实际 ${db}`);
if (!pass) fail('缺少密码');
console.log(`[assert-dev-db] OK host=${host} user=${user} db=${db}（凭据不回显）`);
```

**本地实测结果（2026-11-17，临时目录执行后已删除）：**

| 反例 | 结果 |
|---|---|
| 缺失 DATABASE_URL | ABORT，exit=1 ✅ |
| 错误库名 playmate22_test | ABORT，exit=1 ✅ |
| 错误用户名 playmate22_app | ABORT，exit=1 ✅ |
| 错误主机 10.0.0.8 | ABORT，exit=1 ✅ |
| 非 URL 字符串 | ABORT，exit=1 ✅ |
| 错误协议 postgres:// | ABORT，exit=1 ✅ |
| 缺密码 | ABORT，exit=1 ✅ |
| 密码含转义字符（decodeURIComponent 容错） | OK，exit=0 ✅ |
| 正例（playmate22_dev@127.0.0.1） | OK，exit=0 ✅ |

所有 ABORT 输出均不含密码或完整连接串（错误库名/用户名除外——它们本身就是被检字段值，非凭据）。

**执行点两处（缺一不执行）：**

```bash
# 迁移前（&& 链：断言失败迁移不执行）
set -a; . /opt/playmate22/backend-dev/.env.dev; set +a
node scripts/assert-dev-db.mjs && npx prisma migrate deploy

# 启动前（start-dev.sh，属主 playmate22，700）
#!/bin/bash
set -euo pipefail
cd /opt/playmate22/backend-dev
set -a; . ./.env.dev; set +a
node scripts/assert-dev-db.mjs
exec node dist/server.js
# 启动：sudo -u playmate22 nohup /opt/playmate22/backend-dev/start-dev.sh > /tmp/pm_dev_server.log 2>&1 &
```

---

## 五、其余方案（v3 不变，摘要）

- **目录**：`/opt/playmate22/backend-dev/` 全部 `chown playmate22:playmate22`；源码 tar `--owner=playmate22` 解包；`npm ci` + `tsc -p tsconfig.build.json` 均以 playmate22 执行；`.env.dev`（600）在 backend-dev 目录内
- **上传内容**：`src/ prisma/ package.json package-lock.json tsconfig.json tsconfig.build.json`（含新增 `scripts/assert-dev-db.mjs`）；排除 `dist/ node_modules/ .env* tests/`
- **库**：`CREATE DATABASE playmate22_dev CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
- **种子**：`ADMIN_SEED_USERNAME=dev_admin`、密码 `openssl rand -hex 16` 服务器侧生成，只写 `/root/.pm_dev_admin_credentials`（600 root，一次性），不落代码/日志/Git
- **支付断路**：`.env.dev` 无任何 `WECHAT_*` → PAY_NOT_CONFIGURED（代码级核实）；白名单空集；`FORMAL_GOODS_ON_SALE=false` 保持
- **本地连接（形态 B）**：`ssh -N -L 13001:127.0.0.1:3001`；本地 `admin` 以 `VITE_PROXY_TARGET=http://127.0.0.1:13001 npm run dev` 启动（v2 核实：代理变量为 `VITE_PROXY_TARGET`，`process.env` 不读 `.env.local`）

## 六、最终执行清单与预计修改路径

| # | 动作 | 路径/目标 | 性质 |
|---|---|---|---|
| 1 | 基线：`/opt/playmate22/backend` 目录哈希快照（只读） | 本地记录 | 只读 |
| 2 | 建库 `playmate22_dev` | 服务器 MySQL | 新增 |
| 3 | 建账号 `playmate22_dev@127.0.0.1`（仅 dev 库权限）+ `SHOW GRANTS` 复核 | 服务器 MySQL | 新增 |
| 4 | 创建 `/opt/playmate22/backend-dev/`（playmate22 属主） | 新目录 | 新增 |
| 5 | 上传 c5f6ae6 源码 + `assert-dev-db.mjs` | `backend-dev/` | 新增 |
| 6 | `npm ci` + `tsc` 构建（playmate22 执行） | `backend-dev/{node_modules,dist}` | 新增 |
| 7 | 写 `.env.dev`（600）+ `start-dev.sh`（700） | `backend-dev/` | 新增 |
| 8 | 断言 → `prisma migrate deploy` | `playmate22_dev` | 新增 |
| 9 | 断言随启动脚本 → dev 后端 3001（playmate22 用户） | `/tmp/pm_dev_server.log` | 新增 |
| 10 | dev_admin 凭据 → `/root/.pm_dev_admin_credentials`（600 root） | 服务器 | 新增 |
| 11 | `SHOW GRANTS FOR 'playmate22_dev'@'127.0.0.1'` 复核仅 dev 库 | 服务器 MySQL | 只读 |
| 12 | 本机隧道 13001 + admin 启动 + dev_admin 登录 + 兑换码页加载即停 | 本机 | 会话级 |
| 13 | 完好性复验：backend 目录哈希对比 + 线上 `/api/health`（只读） | — | 只读 |
| 14 | 交付报告 | — | — |

**绝不出现的路径**：`playmate22_test`（零连接零查询）、`/opt/playmate22/backend/*`（零修改）、公网 3306、任何兑换码写入。

## 七、风险说明

| 风险 | 等级 | 缓解 |
|---|---|---|
| 上传/构建误触线上目录 | 中 | 动作限定 backend-dev；基线哈希前后复验（只读） |
| 断言脚本自身缺陷 | 低 | v4 已修复 `url.parse` 不解析凭据的真实缺陷；8 反例 2 正例本地实测全部符合预期 |
| `@127.0.0.1` 与连接方式不匹配导致认证失败 | 低 | skip_name_resolve=0 且连接地址精确一致；若认证失败即停，不改账号授权 |
| dev 3001 与线上 3000 混淆 | 低 | 独立日志、health 返回 development、进程属主与工作目录均可辨 |
| npm ci 拉包失败 | 低 | 只影响 backend-dev；失败即停 |
| dev_admin 密码经 shell 变量 | 低 | 不回显不落盘；/root 一次性文件，查看后即删 |
| 隧道断线 | 低 | 重连即可 |
| 服务器残留 .env.bak×3 + .broken、残留库 migrate_verify | 信息 | 不动 |

## 八、待授权

回复「**执行**」即按 §六 1→14 推进；任一步骤失败即停、报告、等待指示。全程不生成兑换码——生成 1 个 / 1 天有效测试码在您下一步单独指令后才执行。
