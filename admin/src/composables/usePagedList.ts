import { ref, type Ref } from 'vue';
import { ApiError, isNotConnected } from '@/api/http';
import type { ListParams, Paged } from '@/api/modules';

export type ApiState = 'loading' | 'ok' | 'unavailable' | 'error';

/**
 * 列表页通用状态机：
 * - 后端未实现该接口（404）或数据库不可用（503）→ unavailable，页面显示「未接入」
 * - 其他异常 → error
 * - 成功但无数据 → ok + 空列表（页面显示空状态，不伪造数据）
 */
export function usePagedList<T>(
  fetcher: (params: ListParams) => Promise<Paged<T>>,
  defaultQuery: ListParams = {},
) {
  const rows = ref([]) as Ref<T[]>;
  const total = ref(0);
  const page = ref(1);
  const pageSize = ref(20);
  const state = ref<ApiState>('loading');
  const message = ref('');
  const query = ref<ListParams>({ ...defaultQuery });
  // 请求序号：仅最后一次请求的结果允许写入，避免旧请求覆盖新结果
  let requestSeq = 0;

  async function load(): Promise<void> {
    const seq = ++requestSeq;
    state.value = 'loading';
    message.value = '';
    try {
      const result = await fetcher({ ...query.value, page: page.value, pageSize: pageSize.value });
      if (seq !== requestSeq) return;
      rows.value = result.items ?? [];
      total.value = result.total ?? 0;
      state.value = 'ok';
    } catch (error) {
      if (seq !== requestSeq) return;
      rows.value = [];
      total.value = 0;
      if (error instanceof ApiError && isNotConnected(error)) {
        state.value = 'unavailable';
        message.value =
          error.status === 404
            ? `接口不存在（404）：${error.message}`
            : `后端暂不可用：${error.message}`;
      } else {
        state.value = 'error';
        message.value = error instanceof ApiError ? error.message : '请求失败，请稍后重试';
      }
    }
  }

  function search(): void {
    page.value = 1;
    void load();
  }

  function reset(): void {
    query.value = { ...defaultQuery };
    page.value = 1;
    void load();
  }

  function changePage(next: number): void {
    page.value = next;
    void load();
  }

  return { rows, total, page, pageSize, state, message, query, load, search, reset, changePage };
}
