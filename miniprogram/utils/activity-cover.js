/**
 * 活动封面解析
 *
 * 背景：data/activities.js 里 52 条活动只有少数带 coverImage，服务端 activities 表
 * 的 cover_image 也大量为空 → 列表里出现「没有图片」的活动。
 * 这里按「活动 id / 标题关键词 → 服务器上真实存在的素材文件」做一次确定映射。
 *
 * 约定：
 *   - 只映射服务器 /var/www/playmate22/assets/activities/ 下确实存在的 21 个文件；
 *   - 匹配不到就返回空字符串，由页面显示中性占位，不拿无关的默认图冒充；
 *   - 返回相对路径 '/assets/activities/xxx.png'，交给 resolveAssetUrl 统一拼域名。
 */

const COVER_RULES = [
  { id: 'act-01', keywords: ['沙沙响', '纸条'], file: 'paper_sound_detail.png' },
  { id: 'act-02', keywords: ['飞机'], file: 'airplane_tummy_detail.png' },
  { id: 'act-03', keywords: ['触觉盒', '感官盒'], file: 'sensory_box_detail.png' },
  { id: 'act-04', keywords: ['照镜子', '镜子'], file: 'mirror_face_detail.png' },
  { id: 'act-05', keywords: ['躲猫猫'], file: 'seek_hide_seek_detail.png' },
  { id: 'act-06', keywords: ['小星星', '星星瓶'], file: 'glitter_bottle_detail.png' },
  { id: 'act-07', keywords: ['拍拍鼓', '节奏律动'], file: 'drum_rhythm_detail.png' },
  { id: 'act-08', keywords: ['抓大球', '大球'], file: 'ball_grasp_detail.png' },
  { id: 'act-09', keywords: ['声音模仿'], file: 'vocal_imitation_detail.png' },
  { id: 'act-10', keywords: ['推推乐'], file: 'block_stack_push_detail.png' },
  { id: 'act-11', keywords: ['拉长音', '小动物叫声'], file: 'animal_sounds_detail.png' },
  { id: 'act-12', keywords: ['手绢'], file: 'handkerchief_pull_detail.png' },
  { id: 'act-13', keywords: ['脚丫'], file: 'foot_discovery_detail.png' },
  { id: 'act-14', keywords: ['抱抱', '布偶'], file: 'teddy_hug_detail.png' },
  { id: 'act-15', keywords: ['寻宝'], file: 'cup_treasure_detail.png' },
  { id: 'act-16', keywords: ['搬运工', '软积木'], file: 'soft_block_mover_detail.png' },
  { id: 'act-17', keywords: ['摇摆', '音乐摇摆'], file: 'music_sway_detail.png' },
  { id: 'act-18', keywords: ['鼓掌', '拍拍手'], file: 'hand_clapping_detail.png' },
  { id: 'act-19', keywords: ['嗅觉', '气味'], file: 'scent_sniff_detail.png' },
  { id: 'act-20', keywords: ['爬行', '俯卧', '趴趴'], file: 'tummy_crawling_detail.png' },
  { id: 'act-23', keywords: ['黑白卡'], file: 'black_white_cards_detail.png' }
];

/** 已知活动 id → 素材文件（快速命中，避免关键词误判） */
const BY_ID = COVER_RULES.reduce(function (acc, rule) {
  acc[rule.id] = rule.file;
  return acc;
}, {});

/**
 * 推断封面相对路径
 * @param {{id?:string,title?:string}} act
 * @returns {string} '/assets/activities/xxx.png' 或 ''（无对应素材）
 */
function guessCoverPath(act) {
  if (!act) return '';
  const id = act.id ? String(act.id) : '';
  if (id && BY_ID[id]) return '/assets/activities/' + BY_ID[id];

  const title = act.title ? String(act.title) : '';
  if (!title) return '';
  for (let i = 0; i < COVER_RULES.length; i += 1) {
    const rule = COVER_RULES[i];
    for (let j = 0; j < rule.keywords.length; j += 1) {
      if (title.indexOf(rule.keywords[j]) >= 0) return '/assets/activities/' + rule.file;
    }
  }
  return '';
}

/**
 * 解析「可直接渲染」的封面地址（同一活动恒返回同一个字符串）
 *
 * 之所以要统一入口：以前「直连服务器」「本地兜底」「缓存」三条路径各自拼 URL，
 * 同一张图会出现 https://… 与 /assets/… 两种写法，图片组件按 URL 做缓存，
 * 于是同一张图被下载两次，首屏又慢又容易超时白屏。
 * 这里带一层记忆化，保证全站是同一个 key。
 */
const COVER_URL_CACHE = Object.create(null);

function resolveCoverUrl(act) {
  if (!act) return '';
  const { resolveAssetUrl } = require('./asset-url');
  const raw = act.coverImage;

  // 用户实拍照片（wxfile:// 临时文件、http 以外的自定义路径）不进缓存，直接透传
  const cacheable = !raw
    || raw.indexOf('/assets/') === 0
    || raw.indexOf('https://') === 0
    || raw.indexOf('http://') === 0;

  const id = act.id ? String(act.id) : '';
  const title = act.title || act.activityTitle || '';
  const cacheKey = id + '|' + title;

  if (cacheable && COVER_URL_CACHE[cacheKey] !== undefined) return COVER_URL_CACHE[cacheKey];

  let url = '';
  if (raw && typeof raw === 'string') {
    url = resolveAssetUrl(raw);
  } else {
    const guessed = guessCoverPath({ id: id, title: title });
    url = guessed ? resolveAssetUrl(guessed) : '';
  }

  if (cacheable) COVER_URL_CACHE[cacheKey] = url;
  return url;
}

module.exports = { guessCoverPath, resolveCoverUrl };
