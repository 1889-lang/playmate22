import { env } from '../config/env.js';
import { AppError } from './errors.js';

/**
 * 微信小程序登录（code2session）封装。
 *
 * 安全约定：
 *   - AppID / AppSecret 只从服务端环境变量读取，不接受任何请求参数覆盖
 *   - session_key 只在内存中用于本次换取 openid，不返回前端、不落库、不写日志
 *   - 日志中只记录 errcode / http 状态，绝不记录 secret、js_code、完整 URL 或响应原文
 */

const JSCODE2SESSION_URL = 'https://api.weixin.qq.com/sns/jscode2session';
/** 换取 openid 的超时时间：微信接口正常在 1 秒内返回，5 秒足够且不会拖住上游请求 */
const REQUEST_TIMEOUT_MS = 5000;

/** 微信登录所需配置 */
export interface WechatConfig {
  appId: string;
  appSecret: string;
}

/** 换取结果：只保留后续需要的字段，session_key 不向上层暴露 */
export interface WechatSession {
  openId: string;
  unionId?: string;
}

export type WechatConfigResolution =
  | { ok: true; config: WechatConfig }
  | { ok: false; code: 'WECHAT_NOT_CONFIGURED' | 'WECHAT_CONFIG_INCOMPLETE' };

/**
 * 解析微信配置。
 * 两个都没配 → 未配置；只配一个 → 配置不完整（两者必须成对出现）。
 */
export function resolveWechatConfig(): WechatConfigResolution {
  const appId = env.WECHAT_APP_ID;
  const appSecret = env.WECHAT_APP_SECRET;
  if (!appId && !appSecret) return { ok: false, code: 'WECHAT_NOT_CONFIGURED' };
  if (!appId || !appSecret) return { ok: false, code: 'WECHAT_CONFIG_INCOMPLETE' };
  return { ok: true, config: { appId, appSecret } };
}

/** 微信返回的错误码到 HTTP 语义的映射（只映射可判定的登录失败） */
const INVALID_CODE_ERRCODES = new Set([40029, 40163, 40226, 41008]);
/** 服务端配置类错误：AppID/AppSecret 不匹配或不可用 */
const CONFIG_ERRCODES = new Set([40013, 40125, 41002, 41004]);

/** 调用微信接口换取 openid；任何异常都转成明确的 AppError */
export async function exchangeCodeForSession(
  code: string,
  config: WechatConfig,
): Promise<WechatSession> {
  const raw = await fetchJsCode2Session(code, config);
  return raw.unionId ? { openId: raw.openId, unionId: raw.unionId } : { openId: raw.openId };
}

/**
 * 换取 openid + session_key。
 *
 * 虚拟支付的用户态签名 signature = HMAC-SHA256(sessionKey, signData) 需要 session_key，
 * 而登录流程刻意不保存它。这里按「下单时用一次性 code 现换现用」的方式处理：
 *   - 客户端在调起支付前 wx.login 取新 code，随下单请求一起提交
 *   - 服务端换到 session_key 后只在本次请求内计算签名，随后立即丢弃
 *   - 不落库、不写日志、不返回前端，避免长期保存用户会话密钥
 * 注意：code 只能使用一次，下单失败需客户端重新 wx.login 再试。
 */
export async function exchangeCodeForSessionKey(
  code: string,
  config: WechatConfig,
): Promise<{ openId: string; sessionKey: string }> {
  const raw = await fetchJsCode2Session(code, config);
  if (!raw.sessionKey) {
    throw new AppError(502, 'WECHAT_SESSION_KEY_MISSING', '微信未返回会话密钥，请重新登录后重试');
  }
  return { openId: raw.openId, sessionKey: raw.sessionKey };
}

interface RawSession {
  openId: string;
  unionId?: string;
  sessionKey: string;
}

/** code2session 的公共实现（两个导出函数共用，避免两份重复的错误映射） */
async function fetchJsCode2Session(code: string, config: WechatConfig): Promise<RawSession> {
  const url =
    `${JSCODE2SESSION_URL}?appid=${encodeURIComponent(config.appId)}` +
    `&secret=${encodeURIComponent(config.appSecret)}` +
    `&js_code=${encodeURIComponent(code)}` +
    '&grant_type=authorization_code';

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let payload: unknown;
  try {
    const response = await fetch(url, { method: 'GET', signal: controller.signal });
    if (!response.ok) {
      throw new AppError(502, 'WECHAT_UPSTREAM_ERROR', '微信登录服务暂时不可用，请稍后重试');
    }
    payload = await response.json();
  } catch (error) {
    if (error instanceof AppError) throw error;
    // 超时 / DNS / 网络中断：不把底层错误原文透出，也不记录 URL（含 secret）
    throw new AppError(502, 'WECHAT_UPSTREAM_ERROR', '微信登录服务暂时不可用，请稍后重试');
  } finally {
    clearTimeout(timer);
  }

  if (!payload || typeof payload !== 'object') {
    throw new AppError(502, 'WECHAT_UPSTREAM_ERROR', '微信登录返回数据格式异常');
  }

  const data = payload as {
    openid?: unknown;
    unionid?: unknown;
    session_key?: unknown;
    errcode?: unknown;
    errmsg?: unknown;
  };

  const errcode = typeof data.errcode === 'number' ? data.errcode : 0;
  if (errcode !== 0) {
    if (INVALID_CODE_ERRCODES.has(errcode)) {
      throw new AppError(401, 'WECHAT_CODE_INVALID', '微信登录凭证无效或已过期，请重新登录');
    }
    if (CONFIG_ERRCODES.has(errcode)) {
      // 配置错误是服务端问题，不能伪装成用户凭证错误
      throw new AppError(503, 'WECHAT_CONFIG_INVALID', '微信登录配置不可用，请联系管理员');
    }
    throw new AppError(502, 'WECHAT_UPSTREAM_ERROR', '微信登录失败，请稍后重试', { errcode });
  }

  const openId = typeof data.openid === 'string' ? data.openid.trim() : '';
  if (!openId) {
    // 未拿到 openid 属于上游异常，绝不用空值创建用户
    throw new AppError(502, 'WECHAT_OPENID_MISSING', '微信登录未返回用户标识');
  }

  const unionId = typeof data.unionid === 'string' && data.unionid.trim() ? data.unionid.trim() : undefined;
  const sessionKey = typeof data.session_key === 'string' ? data.session_key : '';
  return { openId, unionId, sessionKey };
}

/* ------------------------------ 测试注入 ------------------------------ */

type ExchangeImpl = (code: string, config: WechatConfig) => Promise<WechatSession>;
type ExchangeKeyImpl = (code: string, config: WechatConfig) => Promise<{ openId: string; sessionKey: string }>;

let exchangeOverride: ExchangeImpl | null = null;
let exchangeKeyOverride: ExchangeKeyImpl | null = null;
let configOverride: WechatConfigResolution | null = null;

/**
 * 仅供自动化测试注入微信接口替身与配置，生产代码不得调用。
 * 传 null 恢复真实实现（读取环境变量 + 请求微信接口）。
 */
export function __setWechatForTest(
  options: {
    exchange?: ExchangeImpl;
    exchangeKey?: ExchangeKeyImpl;
    config?: WechatConfigResolution;
  } | null,
): void {
  exchangeOverride = options?.exchange ?? null;
  exchangeKeyOverride = options?.exchangeKey ?? null;
  configOverride = options?.config ?? null;
}

/** 生效的配置解析（测试可覆盖） */
export function currentWechatConfig(): WechatConfigResolution {
  return configOverride ?? resolveWechatConfig();
}

/** 生效的换取实现（测试可覆盖） */
export function currentExchangeImpl(): ExchangeImpl {
  return exchangeOverride ?? exchangeCodeForSession;
}

/** 生效的「openid + session_key」换取实现（测试可覆盖） */
export function currentExchangeKeyImpl(): ExchangeKeyImpl {
  return exchangeKeyOverride ?? exchangeCodeForSessionKey;
}
