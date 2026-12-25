import { buildQuery, downloadFile, request } from './http';

// ---------- 类型（与后端 Prisma 字段对齐，仅声明后台展示所需字段） ----------

export interface AdminInfo {
  id: string;
  username: string;
  displayName: string | null;
  role: 'super_admin' | 'admin';
}

export interface LoginResult {
  token: string;
  admin: AdminInfo;
}

export interface Paged<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

/** 列表接口通用查询参数 */
export type ListParams = {
  page?: number;
  pageSize?: number;
  [key: string]: string | number | undefined;
};

export interface UserRow {
  id: string;
  openId: string;
  status: 'active' | 'disabled';
  createdAt: string;
}

export interface BabyRow {
  id: string;
  userId: string;
  /** 所属用户微信 openid（后端 admin/babies 返回，用于客服核对身份） */
  userOpenId: string | null;
  nickname: string | null;
  birthday: string | null;
  createdAt: string;
}

export type ReviewStatus = 'approved' | 'pending_safety_audit';

export interface ActivityRow {
  id: string;
  title: string;
  subtitle: string | null;
  ageRange: string;
  category: string;
  duration: string;
  coverImage: string | null;
  isReviewed: boolean;
  reviewStatus: ReviewStatus;
  auditReason: string | null;
  accentColor: string | null;
  updatedAt?: string;
  /** 收费配置（列表与详情接口都会带回；null = 待配置） */
  pricingType?: ActivityPricingType | null;
  pricingThemeId?: string | null;
  pricingThemeTitle?: string | null;
  pricingConfigured?: boolean;
  pricingLabel?: string;
  pricingUpdatedAt?: string | null;
}

export interface RecordRow {
  id: string;
  userId: string;
  activityId: string | null;
  activityTitle: string;
  durationMinutes: number | null;
  totalCount: number | null;
  mood: string | null;
  coverImage: string | null;
  playedAt: string;
}

export interface FeedbackRow {
  id: string;
  userId: string | null;
  type: 'bug' | 'content' | 'suggestion' | 'other';
  content: string;
  status: 'pending' | 'processing' | 'resolved' | 'closed';
  handledByAdminId: string | null;
  handledAt: string | null;
  createdAt: string;
}

/** 活动详情：后端返回全部原始内容字段，JSON 字段原样透出 */
export interface ActivityDetail extends ActivityRow {
  materials: string[];
  prerequisite: string | null;
  steps: Array<{ stepNumber: number; title: string; description: string }>;
  parentPrompt: string | null;
  observationTips: string[] | null;
  alternativePlay: string | null;
  developmentalDomain: string | null;
  safetyReminder: string | null;
  stopCondition: string | null;
  source: string | null;
  isVip: boolean;
  createdAt: string;
}

// ---------- 认证 ----------

export function login(username: string, password: string): Promise<LoginResult> {
  return request<LoginResult>('/admin/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username, password }),
  });
}

export function fetchMe(): Promise<{ admin: AdminInfo }> {
  return request<{ admin: AdminInfo }>('/admin/auth/me');
}

// ---------- 列表（后端列表接口尚未实现，调用会返回 404，页面据此显示未接入） ----------

export function listUsers(params: ListParams): Promise<Paged<UserRow>> {
  return request<Paged<UserRow>>(`/admin/users${buildQuery(params)}`);
}

export function listBabies(params: ListParams): Promise<Paged<BabyRow>> {
  return request<Paged<BabyRow>>(`/admin/babies${buildQuery(params)}`);
}

export function listActivities(params: ListParams): Promise<Paged<ActivityRow>> {
  return request<Paged<ActivityRow>>(`/admin/activities${buildQuery(params)}`);
}

export function listRecords(params: ListParams): Promise<Paged<RecordRow>> {
  return request<Paged<RecordRow>>(`/admin/records${buildQuery(params)}`);
}

export function listFeedback(params: ListParams): Promise<Paged<FeedbackRow>> {
  return request<Paged<FeedbackRow>>(`/admin/feedback${buildQuery(params)}`);
}

/** 邀请记录（只读列表）：任务状态与奖励发放情况均由服务端打卡链路维护 */
export interface InviteRow {
  id: string;
  inviterId: string;
  inviteeId: string;
  inviteCode: string;
  boundAt: string;
  deadlineAt: string;
  validDaysCount: number;
  status: 'pending' | 'completed' | 'expired';
  rewardedAt: string | null;
  inviterRewarded: boolean;
  inviterSkipReason: string | null;
  /** 被邀请人是否已拿到自己的 3 天（与邀请人额度无关） */
  inviteeRewarded: boolean;
  createdAt: string;
  rewardState: 'none' | 'pending' | 'success' | 'skipped' | 'failed';
  rewardAttempts: number;
  rewardLastError: string | null;
  rewardNextRetryAt: string | null;
  inviter: { id: string; createdAt: string; status: string } | null;
  invitee: { id: string; createdAt: string; status: string } | null;
}

export function listInvites(params: ListParams): Promise<Paged<InviteRow>> {
  return request<Paged<InviteRow>>(`/admin/invites${buildQuery(params)}`);
}

/** 邀请奖励发放流水：每次发放一条，双方各一条，role 区分邀请人/被邀请人 */
export interface InviteRewardRow {
  id: string;
  userId: string;
  source: string;
  relatedRecordId: string;
  role: 'inviter' | 'invitee' | null;
  days: number;
  beforeExpireAt: string | null;
  afterExpireAt: string;
  createdAt: string;
}

export function listInviteRewards(params: ListParams): Promise<Paged<InviteRewardRow>> {
  return request<Paged<InviteRewardRow>>(`/admin/invites/rewards${buildQuery(params)}`);
}

/** 会员订单（只读）：支付状态由服务端主动查单确认，权益发放状态独立追踪 */
export interface OrderRow {
  orderNo: string;
  userId: string;
  productId: string | null;
  productName: string | null;
  /** formal=正式会员商品；test=内部体验商品（vip_test_1d） */
  productType: 'formal' | 'test';
  vipDays: number;
  amount: string;
  paidFee: number | null;
  status: 'created' | 'paid' | 'refunded' | 'closed';
  payChannel: string | null;
  transactionId: string | null;
  wxOrderId: string | null;
  paidAt: string | null;
  grantState: 'none' | 'pending' | 'success' | 'failed';
  grantAttempts: number;
  grantError: string | null;
  grantedAt: string | null;
  grantNextRetryAt: string | null;
  createdAt: string;
  /** 异常订单识别结果（空数组 = 正常） */
  abnormalFlags: string[];
}

export function listOrders(params: ListParams): Promise<Paged<OrderRow>> {
  return request<Paged<OrderRow>>(`/admin/orders${buildQuery(params)}`);
}

/** 兑换码行（已用/停用的码后端做了部分打码，仅 active 码完整返回） */
export interface RedeemRow {
  id: string;
  code: string;
  days: number;
  status: 'active' | 'used' | 'disabled';
  note: string | null;
  batch: string | null;
  usedBy: string | null;
  usedAt: string | null;
  createdAt: string;
}

export interface RedeemBatchResult {
  /** 新生成的明文码（仅在创建响应中出现一次，请立即导出保存） */
  codes: string[];
  inserted: number;
  skipped: number;
}

export function listRedeems(params: ListParams): Promise<Paged<RedeemRow>> {
  return request<Paged<RedeemRow>>(`/admin/redeems${buildQuery(params)}`);
}

export function createRedeemBatch(payload: {
  count: number;
  days: number;
  batch?: string;
  note?: string;
}): Promise<RedeemBatchResult> {
  return request<RedeemBatchResult>('/admin/redeems', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function disableRedeemCode(id: string): Promise<{ id: string; status: string }> {
  return request<{ id: string; status: string }>(`/admin/redeems/${encodeURIComponent(id)}/disable`, {
    method: 'POST',
  });
}

/** 批次汇总行（batch 为 null 表示未分批的散码） */
export interface RedeemBatchRow {
  batch: string | null;
  total: number;
  active: number;
  used: number;
  disabled: number;
  days: number;
  firstCreatedAt: string | null;
  lastCreatedAt: string | null;
}

export function listRedeemBatches(): Promise<{ items: RedeemBatchRow[] }> {
  return request<{ items: RedeemBatchRow[] }>('/admin/redeems/batches');
}

/** 核销记录行：已核销码 + 对应的会员发放流水 */
export interface RedeemRedemptionRow {
  code: string;
  days: number;
  usedBy: string | null;
  usedAt: string | null;
  grantDays: number | null;
  beforeExpireAt: string | null;
  afterExpireAt: string | null;
  grantedAt: string | null;
}

export function listRedemptions(params: ListParams): Promise<Paged<RedeemRedemptionRow>> {
  return request<Paged<RedeemRedemptionRow>>(`/admin/redeems/redemptions${buildQuery(params)}`);
}

/** CSV 导出（带登录态下载；与列表同口径：已核销/已作废码打码） */
export function exportRedeemsCsv(params: { status?: string; batch?: string; code?: string }): Promise<void> {
  return downloadFile(`/admin/redeems/export${buildQuery(params)}`, 'redeem-codes.csv');
}

// ---------- 会员管理 ----------

export type MemberStatusFilter = 'active' | 'expired' | 'none';

export interface MemberRow {
  userId: string;
  openId: string;
  userStatus: 'active' | 'disabled';
  createdAt: string;
  membershipStartsAt: string | null;
  membershipExpiresAt: string | null;
  membershipSource: string | null;
  membershipEntitlementStatus: string | null;
  isActiveMember: boolean;
  grantCount: number;
  totalGrantDays: number;
  lastGrantAt: string | null;
}

export function listMembers(params: ListParams): Promise<Paged<MemberRow>> {
  return request<Paged<MemberRow>>(`/admin/members${buildQuery(params)}`);
}

export interface MemberEntitlement {
  id: string;
  type: 'membership' | 'theme';
  themeId: string | null;
  source: string;
  status: string;
  startsAt: string;
  expiresAt: string | null;
  createdAt: string;
}

export interface MemberGrant {
  id: string;
  source: string;
  role: string | null;
  relatedRecordId: string;
  days: number;
  beforeExpireAt: string | null;
  afterExpireAt: string;
  createdAt: string;
}

export interface MemberDetail {
  user: { id: string; openId: string; status: string; createdAt: string };
  entitlements: MemberEntitlement[];
  grants: MemberGrant[];
}

export function fetchMemberDetail(userId: string): Promise<MemberDetail> {
  return request<MemberDetail>(`/admin/members/${encodeURIComponent(userId)}`);
}

/**
 * 人工补偿（super_admin 专用）：权限与审计在后端。
 * 当前阶段后端不实际发放（开关 + 评审约束），成功也只代表「审计留痕」。
 */
export interface CompensateResult {
  statusCode: number;
  code: string;
  message: string;
}

export function compensateMember(
  userId: string,
  payload: { days: number; reason: string },
): Promise<CompensateResult> {
  return request<CompensateResult>(`/admin/members/${encodeURIComponent(userId)}/compensate`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

/** 活动详情（只读）：返回全部原始字段，供详情抽屉完整展示 */
export function fetchActivityDetail(id: string): Promise<ActivityDetail> {
  return request<ActivityDetail>(`/admin/activities/${encodeURIComponent(id)}`);
}

/** 活动编辑：后端仅接受这五个字段，其他字段会被明确拒绝 */
export interface ActivityUpdatePayload {
  title?: string;
  subtitle?: string | null;
  ageRange?: string;
  category?: string;
  duration?: string;
}

/** PATCH /admin/activities/:id —— 返回更新后的完整活动（与详情结构一致） */
export function updateActivity(id: string, payload: ActivityUpdatePayload): Promise<ActivityDetail> {
  return request<ActivityDetail>(`/admin/activities/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
}

// ---------- 活动开放与收费设置（与安全审核状态相互独立） ----------

export type ActivityPricingType = 'free' | 'vip' | 'theme';

/** 收费配置回显：pricingType 为 null 表示历史数据待配置（非会员不可参与） */
export interface ActivityPricing {
  id: string;
  pricingType: ActivityPricingType | null;
  pricingThemeId: string | null;
  pricingThemeTitle?: string | null;
  pricingConfigured: boolean;
  pricingLabel: string;
  pricingUpdatedAt?: string | null;
  changed?: boolean;
}

/** 收费配置可选主题（仅已发布） */
export interface PricingThemeOption {
  id: string;
  title: string;
  isPaid: boolean;
  price: string | null;
}

export function listPricingThemes(): Promise<{ items: PricingThemeOption[] }> {
  return request<{ items: PricingThemeOption[] }>('/admin/pricing-themes');
}

/**
 * PUT /admin/activities/:id/pricing
 * 已上线（approved）活动修改收费方式时，后端要求 confirm=true（前端先弹二次确认）
 */
export function updateActivityPricing(
  id: string,
  payload: { pricingType: ActivityPricingType; themeId?: string | null; confirm?: boolean },
): Promise<ActivityPricing> {
  return request<ActivityPricing>(`/admin/activities/${encodeURIComponent(id)}/pricing`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export type FeedbackStatus = FeedbackRow['status'];

/** PATCH /admin/feedback/:id —— 仅提交 status，处理人由后端取当前管理员 */
export function updateFeedbackStatus(id: string, status: FeedbackStatus): Promise<FeedbackRow> {
  return request<FeedbackRow>(`/admin/feedback/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify({ status }),
  });
}
