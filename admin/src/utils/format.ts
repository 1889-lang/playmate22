/** 后台通用展示格式化：两个页面共用，避免各自维护一份副本 */

export function formatDateTime(value: string | null): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 反馈类型：与后端 FeedbackType 枚举一一对应 */
export function feedbackTypeLabel(type: string): string {
  const map: Record<string, string> = {
    bug: '功能异常',
    content: '内容问题',
    suggestion: '产品建议',
    other: '其他',
  };
  return map[type] ?? type;
}

/** 处理状态：与后端 FeedbackStatus 枚举一一对应 */
export function feedbackStatusLabel(status: string): string {
  const map: Record<string, string> = {
    pending: '待处理',
    processing: '处理中',
    resolved: '已解决',
    closed: '已关闭',
  };
  return map[status] ?? status;
}

export function feedbackStatusType(status: string): 'success' | 'warning' | 'info' | 'danger' {
  if (status === 'resolved') return 'success';
  if (status === 'processing') return 'warning';
  if (status === 'closed') return 'info';
  return 'danger';
}
