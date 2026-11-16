import { clearSession, getToken } from '@/stores/auth';

const BASE = import.meta.env.VITE_API_BASE || '/api';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

/** 是否属于「后端接口尚未接入」的情形，页面据此显示未接入提示而不是报错 */
export function isNotConnected(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  return error.status === 0 || error.status === 404 || error.status === 503;
}

export async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = getToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(init.headers as Record<string, string> | undefined),
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  let response: Response;
  try {
    response = await fetch(`${BASE}${path}`, { ...init, headers });
  } catch {
    throw new ApiError(0, 'NETWORK_ERROR', '无法连接后端服务，请确认服务已启动');
  }

  if (response.status === 401) {
    clearSession();
    if (!window.location.hash.startsWith('#/login')) {
      window.location.hash = '#/login';
    }
  }

  const text = await response.text();
  const body = text ? (JSON.parse(text) as Record<string, unknown>) : null;

  if (!response.ok) {
    const code = typeof body?.code === 'string' ? body.code : 'HTTP_ERROR';
    const message = typeof body?.message === 'string' ? body.message : `请求失败 (${response.status})`;
    throw new ApiError(response.status, code, message);
  }

  return body as T;
}

export function buildQuery(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') search.set(key, String(value));
  }
  const qs = search.toString();
  return qs ? `?${qs}` : '';
}

/** 文件下载（带登录态）：用于 CSV 导出等二进制/文本响应 */
export async function downloadFile(path: string, fallbackName: string): Promise<void> {
  const token = getToken();
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;

  let response: Response;
  try {
    response = await fetch(`${BASE}${path}`, { headers });
  } catch {
    throw new ApiError(0, 'NETWORK_ERROR', '无法连接后端服务，请确认服务已启动');
  }
  if (!response.ok) {
    throw new ApiError(response.status, 'HTTP_ERROR', `下载失败 (${response.status})`);
  }

  const disposition = response.headers.get('content-disposition') ?? '';
  const match = /filename="?([^";]+)"?/.exec(disposition);
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = match?.[1] ?? fallbackName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}
