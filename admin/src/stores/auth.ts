const TOKEN_KEY = 'pm_admin_token';
const NAME_KEY = 'pm_admin_name';
const ROLE_KEY = 'pm_admin_role';

export type AdminRole = 'super_admin' | 'admin';

export function getToken(): string {
  return localStorage.getItem(TOKEN_KEY) ?? '';
}

export function getAdminName(): string {
  return localStorage.getItem(NAME_KEY) ?? '';
}

/** 当前登录管理员角色（用于前端展示级权限控制，最终以后端校验为准） */
export function getAdminRole(): AdminRole {
  return localStorage.getItem(ROLE_KEY) === 'super_admin' ? 'super_admin' : 'admin';
}

export function setSession(token: string, adminName: string, role?: AdminRole): void {
  localStorage.setItem(TOKEN_KEY, token);
  localStorage.setItem(NAME_KEY, adminName);
  if (role) localStorage.setItem(ROLE_KEY, role);
}

export function clearSession(): void {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(NAME_KEY);
  localStorage.removeItem(ROLE_KEY);
}
