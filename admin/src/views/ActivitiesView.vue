<template>
  <el-card shadow="never">
    <div class="page-header">
      <h2>活动管理</h2>
      <span class="hint">活动 ID 沿用小程序现有编码（act-01 …），审核状态逐条保留</span>
    </div>

    <div class="toolbar">
      <el-input
        v-model="query.keyword"
        placeholder="按活动标题搜索"
        clearable
        style="width: 240px"
        @keyup.enter="search"
        @clear="search"
      />
      <el-select
        v-model="query.reviewStatus"
        placeholder="审核状态"
        clearable
        style="width: 180px"
        @change="search"
      >
        <el-option label="已通过（approved）" value="approved" />
        <el-option label="待安全复核（pending_safety_audit）" value="pending_safety_audit" />
      </el-select>
      <el-select
        v-model="query.pricingType"
        placeholder="开放与收费"
        clearable
        style="width: 160px"
        @change="search"
      >
        <el-option label="免费开放" value="free" />
        <el-option label="会员专享" value="vip" />
        <el-option label="付费主题" value="theme" />
        <el-option label="待配置" value="unconfigured" />
      </el-select>
      <el-button type="primary" @click="search">查询</el-button>
      <el-button @click="reset">重置</el-button>
    </div>

    <ApiStateAlert :state="state" :message="message" />

    <el-table v-loading="state === 'loading'" :data="rows" border>
      <el-table-column prop="id" label="活动 ID" width="100" />
      <el-table-column prop="title" label="标题" min-width="220" show-overflow-tooltip />
      <el-table-column prop="ageRange" label="月龄" width="110" />
      <el-table-column prop="category" label="分类" width="110" />
      <el-table-column prop="duration" label="时长" width="110" />
      <el-table-column label="开放与收费" width="170">
        <template #default="{ row }">
          <el-tag
            :type="row.pricingType === 'free' ? 'success' : row.pricingType === 'vip' ? 'warning' : row.pricingType === 'theme' ? 'danger' : 'info'"
            size="small"
          >
            {{ row.pricingLabel }}
          </el-tag>
          <div v-if="row.pricingType === 'theme' && row.pricingThemeTitle" class="pricing-theme">
            {{ row.pricingThemeTitle }}
          </div>
        </template>
      </el-table-column>
      <el-table-column label="审核状态" width="170">
        <template #default="{ row }">
          <el-tag :type="row.reviewStatus === 'approved' ? 'success' : 'warning'" size="small">
            {{ row.reviewStatus === 'approved' ? '已通过' : '待安全复核' }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column label="操作" width="200" fixed="right">
        <template #default="{ row }">
          <el-button link type="primary" @click="openDetail(row)">查看</el-button>
          <el-button link type="primary" @click="openEdit(row)">编辑</el-button>
          <el-button link type="primary" @click="openPricing(row)">收费设置</el-button>
        </template>
      </el-table-column>
      <template #empty>
        <el-empty description="暂无活动数据" :image-size="80" />
      </template>
    </el-table>

    <el-pagination
      class="pager"
      layout="total, prev, pager, next"
      :total="total"
      :current-page="page"
      :page-size="pageSize"
      :disabled="state !== 'ok'"
      @current-change="changePage"
    />

    <el-drawer v-model="detailVisible" title="活动详情" size="560px">
      <div v-if="detailLoading" class="detail-loading">
        <el-skeleton :rows="6" animated />
      </div>
      <el-alert
        v-else-if="detailError"
        type="error"
        :closable="false"
        show-icon
        :title="`详情加载失败：${detailError}`"
      />
      <template v-else-if="detail">
        <el-descriptions :column="1" border>
          <el-descriptions-item label="活动 ID">{{ detail.id }}</el-descriptions-item>
          <el-descriptions-item label="标题">{{ detail.title }}</el-descriptions-item>
          <el-descriptions-item label="副标题">{{ detail.subtitle || '—' }}</el-descriptions-item>
          <el-descriptions-item label="月龄范围">{{ detail.ageRange }}</el-descriptions-item>
          <el-descriptions-item label="分类">{{ detail.category }}</el-descriptions-item>
          <el-descriptions-item label="时长">{{ detail.duration }}</el-descriptions-item>
          <el-descriptions-item label="审核状态">
            {{ detail.reviewStatus === 'approved' ? '已通过' : '待安全复核' }}
          </el-descriptions-item>
          <el-descriptions-item label="审核说明">{{ detail.auditReason || '—' }}</el-descriptions-item>
          <el-descriptions-item label="开放与收费">
            {{ detail.pricingLabel || '待配置' }}
            <span v-if="detail.pricingType === 'theme' && detail.pricingThemeTitle">
              （主题：{{ detail.pricingThemeTitle }}）
            </span>
            <span v-if="detail.pricingUpdatedAt">｜修改于 {{ detail.pricingUpdatedAt }}</span>
          </el-descriptions-item>
          <el-descriptions-item label="发展领域">{{ detail.developmentalDomain || '—' }}</el-descriptions-item>
          <el-descriptions-item label="内容来源">{{ detail.source || '—' }}</el-descriptions-item>
        </el-descriptions>

        <h3 class="detail-title">材料清单</h3>
        <div v-if="detail.materials && detail.materials.length" class="tag-list">
          <el-tag v-for="(item, index) in detail.materials" :key="index" size="small" type="info">
            {{ item }}
          </el-tag>
        </div>
        <p v-else class="muted">—</p>

        <h3 class="detail-title">前置条件</h3>
        <p class="detail-text">{{ detail.prerequisite || '—' }}</p>

        <h3 class="detail-title">步骤</h3>
        <ol v-if="detail.steps && detail.steps.length" class="step-list">
          <li v-for="step in detail.steps" :key="step.stepNumber">
            <strong>{{ step.title }}</strong>
            <p class="detail-text">{{ step.description }}</p>
          </li>
        </ol>
        <p v-else class="muted">—</p>

        <h3 class="detail-title">家长引导语</h3>
        <p class="detail-text">{{ detail.parentPrompt || '—' }}</p>

        <h3 class="detail-title">观察要点</h3>
        <ul v-if="detail.observationTips && detail.observationTips.length" class="detail-list">
          <li v-for="(tip, index) in detail.observationTips" :key="index">{{ tip }}</li>
        </ul>
        <p v-else class="muted">—</p>

        <h3 class="detail-title">安全提示</h3>
        <p class="detail-text">{{ detail.safetyReminder || '—' }}</p>

        <h3 class="detail-title">停止条件</h3>
        <p class="detail-text">{{ detail.stopCondition || '—' }}</p>

        <h3 class="detail-title">替代玩法</h3>
        <p class="detail-text">{{ detail.alternativePlay || '—' }}</p>

        <p class="muted detail-note">审核状态与安全字段仅作展示，后台不提供修改入口。</p>
      </template>
      <el-empty v-else description="未选择活动" />
    </el-drawer>

    <el-dialog v-model="editVisible" title="编辑活动内容" width="560px" :close-on-click-modal="false">
      <el-form v-if="current" :model="form" label-width="96px">
        <el-form-item label="标题">
          <el-input v-model="form.title" maxlength="120" show-word-limit />
        </el-form-item>
        <el-form-item label="副标题">
          <el-input v-model="form.subtitle" maxlength="255" />
        </el-form-item>
        <el-form-item label="月龄范围">
          <el-input v-model="form.ageRange" placeholder="如 6-8个月" maxlength="32" />
        </el-form-item>
        <el-form-item label="分类">
          <el-input v-model="form.category" maxlength="32" />
        </el-form-item>
        <el-form-item label="时长">
          <el-input v-model="form.duration" placeholder="如 5-8分钟" maxlength="32" />
        </el-form-item>
        <el-alert
          v-if="saveError"
          type="error"
          :closable="false"
          show-icon
          :title="`保存失败：${saveError}`"
        />
        <el-alert
          v-else
          type="info"
          :closable="false"
          show-icon
          title="仅可编辑以上五个字段；审核状态、材料、步骤、安全提示等内容只读"
        />
      </el-form>
      <template #footer>
        <el-button :disabled="saving" @click="editVisible = false">关闭</el-button>
        <el-button type="primary" :loading="saving" @click="save">保存</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="pricingVisible" title="开放与收费设置" width="560px" :close-on-click-modal="false">
      <el-form v-if="pricingTarget" :model="pricingForm" label-width="96px">
        <el-form-item label="活动">
          <span>{{ pricingTarget.id }} · {{ pricingTarget.title }}</span>
        </el-form-item>
        <el-form-item label="审核状态">
          <el-tag :type="pricingTarget.reviewStatus === 'approved' ? 'success' : 'warning'" size="small">
            {{ pricingTarget.reviewStatus === 'approved' ? '已上线' : '待安全复核' }}
          </el-tag>
        </el-form-item>
        <el-form-item label="收费类型">
          <el-radio-group v-model="pricingForm.pricingType">
            <el-radio value="free">免费开放</el-radio>
            <el-radio value="vip">会员专享</el-radio>
            <el-radio value="theme">付费主题</el-radio>
          </el-radio-group>
        </el-form-item>
        <el-form-item v-if="pricingForm.pricingType === 'theme'" label="绑定主题">
          <el-select v-model="pricingForm.themeId" placeholder="选择已发布主题" style="width: 100%">
            <el-option
              v-for="theme in pricingThemes"
              :key="theme.id"
              :label="theme.isPaid ? `${theme.title}（付费主题）` : theme.title"
              :value="theme.id"
            />
          </el-select>
        </el-form-item>
        <el-alert
          type="info"
          :closable="false"
          show-icon
          title="免费开放：所有用户可参与；会员专享：需开通会员；付费主题：需单独购买该主题（会员不自动包含）"
        />
        <el-alert
          v-if="pricingTarget.reviewStatus === 'approved'"
          class="pricing-confirm-alert"
          type="warning"
          :closable="false"
          show-icon
          title="该活动已上线：保存前会弹窗二次确认，修改记录会写入审计日志"
        />
        <el-alert
          v-if="pricingError"
          type="error"
          :closable="false"
          show-icon
          :title="`保存失败：${pricingError}`"
        />
      </el-form>
      <template #footer>
        <el-button :disabled="pricingSaving" @click="pricingVisible = false">关闭</el-button>
        <el-button type="primary" :loading="pricingSaving" @click="savePricing">保存收费设置</el-button>
      </template>
    </el-dialog>
  </el-card>
</template>

<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import ApiStateAlert from '@/components/ApiStateAlert.vue';
import {
  fetchActivityDetail,
  listActivities,
  listPricingThemes,
  updateActivity,
  updateActivityPricing,
  type ActivityDetail,
  type ActivityPricingType,
  type ActivityRow,
  type ActivityUpdatePayload,
  type PricingThemeOption,
} from '@/api/modules';
import { ApiError } from '@/api/http';
import { usePagedList } from '@/composables/usePagedList';

const { rows, total, page, pageSize, state, message, query, load, search, reset, changePage } =
  usePagedList(listActivities, { keyword: '', reviewStatus: '', pricingType: '' });

const detailVisible = ref(false);
const detailLoading = ref(false);
const detailError = ref('');
const detail = ref<ActivityDetail | null>(null);

const editVisible = ref(false);
const current = ref<ActivityRow | null>(null);
const saving = ref(false);
const saveError = ref('');

const form = reactive({
  title: '',
  subtitle: '',
  ageRange: '',
  category: '',
  duration: '',
});

// 详情请求序号：防止旧请求覆盖新选择
let detailSeq = 0;

async function openDetail(row: ActivityRow): Promise<void> {
  const seq = ++detailSeq;
  detail.value = null;
  detailError.value = '';
  detailVisible.value = true;
  detailLoading.value = true;
  try {
    const result = await fetchActivityDetail(row.id);
    if (seq !== detailSeq) return;
    detail.value = result;
  } catch (error) {
    if (seq !== detailSeq) return;
    detailError.value = error instanceof ApiError ? error.message : '请求失败，请稍后重试';
  } finally {
    if (seq === detailSeq) detailLoading.value = false;
  }
}

function openEdit(row: ActivityRow): void {
  current.value = row;
  saveError.value = '';
  form.title = row.title;
  form.subtitle = row.subtitle ?? '';
  form.ageRange = row.ageRange;
  form.category = row.category;
  form.duration = row.duration;
  editVisible.value = true;
}

/** 只提交白名单五个字段；未修改副标题时保持原值，清空则显式提交 null */
async function save(): Promise<void> {
  const target = current.value;
  if (!target || saving.value) return;

  const payload: ActivityUpdatePayload = {
    title: form.title.trim(),
    subtitle: form.subtitle.trim() === '' ? null : form.subtitle.trim(),
    ageRange: form.ageRange.trim(),
    category: form.category.trim(),
    duration: form.duration.trim(),
  };

  if (!payload.title || !payload.ageRange || !payload.category || !payload.duration) {
    saveError.value = '标题、月龄范围、分类、时长均不能为空';
    return;
  }

  saving.value = true;
  saveError.value = '';
  try {
    const updated = await updateActivity(target.id, payload);
    editVisible.value = false;
    ElMessage.success('已保存');
    // 详情抽屉若正展示该活动，同步为最新数据
    if (detail.value?.id === updated.id) detail.value = { ...detail.value, ...updated };
    await load();
  } catch (error) {
    saveError.value = error instanceof ApiError ? error.message : '请求失败，请稍后重试';
  } finally {
    saving.value = false;
  }
}

/* ---------- 开放与收费设置 ---------- */

const pricingVisible = ref(false);
const pricingSaving = ref(false);
const pricingError = ref('');
const pricingTarget = ref<ActivityRow | null>(null);
const pricingThemes = ref<PricingThemeOption[]>([]);
const pricingForm = reactive({
  pricingType: 'free' as ActivityPricingType | 'free' | 'vip' | 'theme',
  themeId: '',
});

function openPricing(row: ActivityRow): void {
  pricingTarget.value = row;
  pricingError.value = '';
  pricingForm.pricingType = (row.pricingType ?? 'free') as ActivityPricingType;
  pricingForm.themeId = row.pricingThemeId ?? '';
  pricingVisible.value = true;
  if (pricingThemes.value.length === 0) {
    void listPricingThemes()
      .then((res) => {
        pricingThemes.value = res.items ?? [];
      })
      .catch(() => {
        pricingError.value = '主题列表加载失败，请关闭后重试';
      });
  }
}

async function savePricing(): Promise<void> {
  const target = pricingTarget.value;
  if (!target || pricingSaving.value) return;

  const nextType = pricingForm.pricingType as ActivityPricingType;
  if (nextType === 'theme' && !pricingForm.themeId) {
    pricingError.value = '选择「付费主题」时必须绑定一个主题';
    return;
  }

  const changed =
    (target.pricingType ?? null) !== nextType ||
    (nextType === 'theme' ? (target.pricingThemeId ?? null) !== pricingForm.themeId : false);
  const needsConfirm = changed && target.reviewStatus === 'approved';

  pricingError.value = '';
  if (needsConfirm) {
    try {
      await ElMessageBox.confirm(
        `该活动已上线。确认将「开放与收费」从「${target.pricingLabel || '待配置'}」改为「${nextType === 'free' ? '免费开放' : nextType === 'vip' ? '会员专享' : '付费主题'}」吗？`,
        '修改已上线活动收费方式',
        { confirmButtonText: '确认修改', cancelButtonText: '取消', type: 'warning' },
      );
    } catch {
      return; // 用户取消
    }
  }

  pricingSaving.value = true;
  try {
    await updateActivityPricing(target.id, {
      pricingType: nextType,
      themeId: nextType === 'theme' ? pricingForm.themeId : null,
      confirm: needsConfirm,
    });
    pricingVisible.value = false;
    ElMessage.success('收费设置已保存');
    await load();
    if (detail.value?.id === target.id) {
      const refreshed = await fetchActivityDetail(target.id);
      detail.value = refreshed;
    }
  } catch (error) {
    pricingError.value = error instanceof ApiError ? error.message : '请求失败，请稍后重试';
  } finally {
    pricingSaving.value = false;
  }
}

onMounted(() => {
  void load();
});
</script>

<style scoped>
.pager {
  margin-top: 16px;
  justify-content: flex-end;
}

.detail-note {
  margin-top: 16px;
  line-height: 1.7;
}

.detail-loading {
  padding: 8px 0;
}

.detail-title {
  font-size: 13px;
  font-weight: 600;
  margin: 18px 0 8px;
  color: #303133;
}

.detail-text {
  margin: 0;
  line-height: 1.7;
  font-size: 13px;
  color: #606266;
}

.detail-list,
.step-list {
  margin: 0;
  padding-left: 20px;
  line-height: 1.8;
  font-size: 13px;
  color: #606266;
}

.step-list li {
  margin-bottom: 6px;
}

.pricing-theme {
  margin-top: 4px;
  font-size: 12px;
  color: #909399;
}

.pricing-confirm-alert {
  margin-top: 10px;
}

.tag-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
</style>
