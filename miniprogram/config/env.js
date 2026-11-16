/**
 * 小程序端环境配置（仅地址与开关，不含任何密钥）
 *
 * 环境识别：wx.getAccountInfoSync().miniProgram.envVersion
 *   develop  → 开发者工具 / 真机调试
 *   trial    → 体验版
 *   release  → 正式版
 *
 * 开发环境走已实测可用的 SSH 隧道：
 *   ssh -N -L 3999:127.0.0.1:3000 ubuntu@<服务器>
 *
 * 正式环境（2026-11-15 起五项条件全部就绪）：
 *   1) ICP 备案通过
 *   2) api.wanmate.cn A 记录 → 122.51.100.141
 *   3) Nginx 443 + Let's Encrypt 有效 HTTPS 证书
 *   4) Nginx 将 /api 反代到 127.0.0.1:3000
 *   5) 微信后台「request 合法域名」已添加 https://api.wanmate.cn
 * 五项齐备后，PROD_READY 已于 D10 经用户授权置为 true。
 */
const DEV_BASE_URL = 'http://127.0.0.1:3999';
const PROD_BASE_URL = 'https://api.wanmate.cn';

/**
 * API 联调目标（显式开关，优先级高于 envVersion 自动分流）：
 *   'prod'  → 一律 https://api.wanmate.cn（预览 / 真机联调阶段用）
 *   'local' → 一律 http://127.0.0.1:3999（本地 SSH 隧道开发）
 *   'auto'  → 按运行版本分流：develop 走本地，trial/release 走生产
 * 预览码（cli preview / 工具预览）运行的是开发版 envVersion='develop'，
 * auto 模式下会打到本地隧道；联调生产 API 时请置为 'prod'。
 */
const API_TARGET = 'prod';

/**
 * 静态图片资源基址（D10 方案 A：活动详情图等大图外置到服务器）。
 * 数据层统一保存 '/assets/...' 相对路径，展示前用 resolveAssetUrl 拼接本基址；
 * gh_qrcode.png（823B，本地拍立得二维码）仍随包分发，不做外置。
 */
const ASSET_BASE_URL = 'https://api.wanmate.cn';

/** 正式环境是否已具备启用条件（2026-11-15 D10：备案/A 记录/证书/反代/合法域名五项均已就绪，经授权置为 true） */
const PROD_READY = true;

function resolveEnvVersion() {
  try {
    const info = wx.getAccountInfoSync();
    return (info && info.miniProgram && info.miniProgram.envVersion) || 'develop';
  } catch (e) {
    return 'develop';
  }
}

const ENV_VERSION = resolveEnvVersion();

let BASE_URL = '';
let API_ENABLED = false;

if (API_TARGET === 'prod') {
  // 联调模式：所有运行版本统一走生产 API
  BASE_URL = PROD_READY ? PROD_BASE_URL : '';
  API_ENABLED = PROD_READY;
} else if (API_TARGET === 'local') {
  // 本地开发模式：一律走 SSH 隧道，隧道未启动时由调用方静默回退本地数据
  BASE_URL = DEV_BASE_URL;
  API_ENABLED = true;
} else if (ENV_VERSION === 'develop') {
  // auto：开发环境走隧道
  BASE_URL = DEV_BASE_URL;
  API_ENABLED = true;
} else {
  // auto：trial / release 走正式地址
  BASE_URL = PROD_READY ? PROD_BASE_URL : '';
  API_ENABLED = PROD_READY;
}

module.exports = {
  ENV_VERSION,
  API_TARGET,
  BASE_URL,
  API_ENABLED,
  PROD_READY,
  ASSET_BASE_URL,
  /** 公开接口前缀 */
  API_PREFIX: '/api/public',
  /** 单次请求超时（毫秒） */
  REQUEST_TIMEOUT: 8000,
  /** 活动列表缓存键与有效期 */
  CACHE_KEY: 'pm_activities_v1',
  CACHE_TTL: 30 * 60 * 1000,
};
