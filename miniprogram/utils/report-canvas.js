/**
 * 小报 Canvas 绘制（P1）
 *
 * 设计基准：750 × 1500 rpx（V1.1 方案第 4.3 节）。
 * 实际 2D canvas 逻辑尺寸按 375 × 750 px 绘制（1rpx = 0.5px @375 基准），
 * 再由页面用 pixelRatio 放大到物理像素，避免 750×1500×dpr 造成超大位图。
 * 所有尺寸常量仍以 rpx 书写，经 rpx() 换算，便于与方案逐项对照。
 *
 * 边界：
 *   - 复用 polaroid-modal 的 createSelectorQuery / createImage / canvasToTempFilePath 写法；
 *   - 图片加载失败一律回退纯色底 + 活动名首字，不阻断绘制；
 *   - 动态换行 + 行数上限 + 弹性图高，任何模块组合都不溢出画布；
 *   - 不新增依赖、不上传图片、不调用任何服务端接口。
 */

var DESIGN_W = 750;
var DESIGN_H = 1500;
var SCALE = 0.5;
var CANVAS_W = DESIGN_W * SCALE;   // 375
var CANVAS_H = DESIGN_H * SCALE;   // 750

function rpx(v) { return v * SCALE; }

var PAD_X = rpx(56);        // 28
var CONTENT_W = rpx(638);   // 319

// 各区块高度（逻辑 px）
var TOP = 24;
var DATE_H = 20;
var GAP_1 = 10;
var TITLE_H = 52;
var GAP_2 = 12;
var IMG_MIN = rpx(360);     // 180
var IMG_MAX = rpx(600);     // 300
var GAP_3 = 14;
var ACT_NAME_H = 26;
var SUBTITLE_H = 38;
var SEP_H = 18;
var SECTION_HEADER_H = 22;
var TEXT_LINE_H = 20;
var BRAND_H = 62;
var BOTTOM = 20;

var COLOR = {
  bg: '#FAF9F2',
  card: '#FFFFFF',
  ink: '#292524',
  sub: '#85877B',
  green: '#4D7C5F',
  brand: '#62AD78',
  soft: '#EAF1E7',
  line: '#E6EBE0'
};

function clamp(min, value, max) {
  return Math.min(Math.max(value, min), max);
}

/**
 * 计算版面（纯函数，可自动化测试）。
 * 固定模块：标题 / 活动回顾 / 陪伴小记 / 日期与品牌。
 * 可选模块：家长观察 / 下次玩法。
 * 返回 blocks（顺序与高度）、imageHeight、lineLimits、overflow。
 */
function computeLayout(model) {
  var m = model || {};
  var hasObs = !!m.observation;
  var hasAlt = !!m.altPlayText;
  var hasSub = !!m.subtitle;
  var limits = { observation: 3, note: 3, alt: 3 };

  function build(curLimits, spareEach) {
    var fixed = TOP + DATE_H + GAP_1 + TITLE_H + GAP_2 + GAP_3
      + ACT_NAME_H + (hasSub ? SUBTITLE_H : 0) + SEP_H + BRAND_H + BOTTOM;
    var optional =
      (hasObs ? SECTION_HEADER_H + curLimits.observation * TEXT_LINE_H : 0)
      + (SECTION_HEADER_H + curLimits.note * TEXT_LINE_H)
      + (hasAlt ? SECTION_HEADER_H + curLimits.alt * TEXT_LINE_H : 0);
    var nonImage = fixed + optional;
    var imageH = clamp(IMG_MIN, CANVAS_H - nonImage, IMG_MAX);
    var spare = Math.max(0, CANVAS_H - nonImage - imageH);
    var each = spare / 3;

    var blocks = [
      { key: 'top', h: TOP },
      { key: 'date', h: DATE_H },
      { key: 'gap1', h: GAP_1 + each },
      { key: 'title', h: TITLE_H },
      { key: 'gap2', h: GAP_2 + each },
      { key: 'image', h: imageH },
      { key: 'gap3', h: GAP_3 + each },
      { key: 'activityName', h: ACT_NAME_H },
      { key: 'subtitle', h: hasSub ? SUBTITLE_H : 0 },
      { key: 'separator', h: SEP_H },
      { key: 'observation', h: hasObs ? SECTION_HEADER_H + curLimits.observation * TEXT_LINE_H : 0 },
      { key: 'companionNote', h: SECTION_HEADER_H + curLimits.note * TEXT_LINE_H },
      { key: 'altPlay', h: hasAlt ? SECTION_HEADER_H + curLimits.alt * TEXT_LINE_H : 0 },
      { key: 'brand', h: BRAND_H },
      { key: 'bottom', h: BOTTOM }
    ];
    var total = 0;
    for (var i = 0; i < blocks.length; i += 1) total += blocks[i].h;
    return { blocks: blocks, imageHeight: imageH, total: total, spare: spare, lineLimits: curLimits };
  }

  var result = build(limits, 0);
  // 极端组合（观察 + 小发现 + 下次全满且各 3 行）仍超画布时，逐轮压缩行数
  var guard = 0;
  while (result.total > CANVAS_H + 0.5 && guard < 12) {
    guard += 1;
    var reduced = false;
    var order = ['alt', 'observation', 'note'];
    for (var j = 0; j < order.length; j += 1) {
      var k = order[j];
      if (result.lineLimits[k] > 1) {
        result.lineLimits[k] -= 1;
        reduced = true;
        break;
      }
    }
    if (!reduced) break;
    result = build(result.lineLimits, 0);
  }

  result.overflow = Math.max(0, result.total - CANVAS_H);
  result.canvasWidth = CANVAS_W;
  result.canvasHeight = CANVAS_H;
  return result;
}

/**
 * 逐字测量换行，按 maxLines 截断并补省略号。
 * @returns {{lines:string[], truncated:boolean}}
 */
function wrapLines(ctx, text, maxWidth, maxLines) {
  var s = String(text === undefined || text === null ? '' : text);
  if (maxLines <= 0) return { lines: [], truncated: s.length > 0 };
  var lines = [];
  var cur = '';
  var consumed = 0;

  for (var i = 0; i < s.length; i += 1) {
    var ch = s.charAt(i);
    if (ch === '\n') {
      lines.push(cur);
      cur = '';
      consumed = i + 1;
      if (lines.length >= maxLines) break;
      continue;
    }
    var next = cur + ch;
    var width = 0;
    try { width = ctx.measureText(next).width; } catch (e) { width = 0; }
    if (width > maxWidth && cur) {
      lines.push(cur);
      if (lines.length >= maxLines) { consumed = i; break; }
      cur = ch;
    } else {
      cur = next;
    }
    consumed = i + 1;
  }
  if (lines.length < maxLines && cur) {
    lines.push(cur);
    consumed = s.length;
  }
  var truncated = consumed < s.length;
  if (truncated && lines.length) {
    var last = lines[lines.length - 1];
    lines[lines.length - 1] = (last.length ? last.slice(0, -1) : '') + '…';
  }
  return { lines: lines, truncated: truncated };
}

/** 手写圆角矩形（不依赖 roundRect，避免基础库差异） */
function roundRect(ctx, x, y, w, h, r) {
  var radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

/** 居中裁剪绘制图片；无效图返回 false，调用方回退纯色底 */
function drawCoverImage(ctx, img, x, y, w, h) {
  if (!img || !img.width || !img.height) return false;
  try {
    var scale = Math.max(w / img.width, h / img.height);
    var dw = img.width * scale;
    var dh = img.height * scale;
    ctx.save();
    roundRect(ctx, x, y, w, h, 12);
    ctx.clip();
    ctx.drawImage(img, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
    ctx.restore();
    return true;
  } catch (e) {
    return false;
  }
}

/** 加载图片；失败 / 超时 / 无尺寸一律返回 null（由绘制层回退） */
function loadImage(canvas, src) {
  return new Promise(function (resolve) {
    if (!src || !canvas || typeof canvas.createImage !== 'function') {
      resolve(null);
      return;
    }
    var settled = false;
    function finish(value) {
      if (settled) return;
      settled = true;
      resolve(value);
    }
    try {
      var img = canvas.createImage();
      img.onload = function () { finish(img && img.width ? img : null); };
      img.onerror = function () { finish(null); };
      img.src = src;
      setTimeout(function () { finish(null); }, 1500);
    } catch (e) {
      finish(null);
    }
  });
}

/** 绘制一个文本模块：小标题 + 正文（按行数上限换行） */
function drawSection(ctx, x, y, h, label, text, limits) {
  ctx.fillStyle = COLOR.soft;
  roundRect(ctx, x, y, CONTENT_W, h, 10);
  ctx.fill();

  ctx.fillStyle = COLOR.green;
  ctx.font = 'bold 11px sans-serif';
  ctx.fillText(label, x + 12, y + 16);

  ctx.fillStyle = COLOR.ink;
  ctx.font = '13px sans-serif';
  var wrapped = wrapLines(ctx, text, CONTENT_W - 24, limits);
  for (var i = 0; i < wrapped.lines.length; i += 1) {
    ctx.fillText(wrapped.lines[i], x + 12, y + SECTION_HEADER_H + 6 + i * TEXT_LINE_H);
  }
}

/**
 * 按 layout 绘制整张小报。
 * @param {CanvasRenderingContext2D} ctx 已 scale(pixelRatio) 的 2D 上下文
 * @param {object} model report-data.buildReportModel 的结果
 * @param {object} layout computeLayout 的结果
 * @param {{photo?:object, cover?:object, qr?:object}} images 已加载的图片对象
 */
function render(ctx, model, layout, images) {
  var m = model || {};
  var imgs = images || {};
  var blocks = layout.blocks;
  var limits = layout.lineLimits;

  ctx.fillStyle = COLOR.bg;
  ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);

  var y = 0;
  for (var i = 0; i < blocks.length; i += 1) {
    var b = blocks[i];
    switch (b.key) {
      case 'date':
        ctx.fillStyle = COLOR.sub;
        ctx.font = '12px sans-serif';
        ctx.fillText(m.dateText || '', PAD_X, y + 14);
        break;

      case 'title':
        ctx.fillStyle = COLOR.ink;
        ctx.font = 'bold 22px sans-serif';
        var t = wrapLines(ctx, m.title || '陪伴小报', CONTENT_W, 2);
        for (var ti = 0; ti < t.lines.length; ti += 1) {
          ctx.fillText(t.lines[ti], PAD_X, y + 24 + ti * 26);
        }
        break;

      case 'image': {
        var ix = PAD_X;
        var iy = y;
        var iw = CONTENT_W;
        var ih = b.h;
        ctx.fillStyle = COLOR.card;
        roundRect(ctx, ix, iy, iw, ih, 12);
        ctx.fill();

        var drawn = drawCoverImage(ctx, imgs.photo, ix, iy, iw, ih)
          || drawCoverImage(ctx, imgs.cover, ix, iy, iw, ih);
        if (!drawn) {
          ctx.fillStyle = COLOR.soft;
          roundRect(ctx, ix, iy, iw, ih, 12);
          ctx.fill();
          var initial = (m.activityTitle || '陪').charAt(0);
          ctx.fillStyle = COLOR.brand;
          ctx.font = 'bold 64px sans-serif';
          ctx.textAlign = 'center';
          ctx.fillText(initial, ix + iw / 2, iy + ih / 2 + 22);
          ctx.textAlign = 'left';
          ctx.fillStyle = COLOR.sub;
          ctx.font = '11px sans-serif';
          ctx.fillText('这次没有配图', ix + 12, iy + ih - 14);
        }
        break;
      }

      case 'activityName':
        ctx.fillStyle = COLOR.ink;
        ctx.font = 'bold 16px sans-serif';
        var an = wrapLines(ctx, m.activityTitle || '陪伴记录', CONTENT_W, 1);
        ctx.fillText(an.lines[0] || '陪伴记录', PAD_X, y + 18);
        break;

      case 'subtitle':
        ctx.fillStyle = COLOR.sub;
        ctx.font = '12px sans-serif';
        var sb = wrapLines(ctx, m.subtitle || '', CONTENT_W, 2);
        for (var si = 0; si < sb.lines.length; si += 1) {
          ctx.fillText(sb.lines[si], PAD_X, y + 16 + si * 18);
        }
        break;

      case 'separator':
        ctx.strokeStyle = COLOR.line;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(PAD_X, y + SEP_H / 2);
        ctx.lineTo(PAD_X + CONTENT_W, y + SEP_H / 2);
        ctx.stroke();
        break;

      case 'observation':
        drawSection(ctx, PAD_X, y, b.h, '家长真实观察', m.observation || '', limits.observation);
        break;

      case 'companionNote':
        drawSection(ctx, PAD_X, y, b.h, '陪伴小记', m.companionNote || '', limits.note);
        break;

      case 'altPlay':
        drawSection(ctx, PAD_X, y, b.h, '下次可以试试', m.altPlayText || '', limits.alt);
        break;

      case 'brand': {
        ctx.fillStyle = COLOR.soft;
        roundRect(ctx, PAD_X, y, CONTENT_W, BRAND_H - 8, 10);
        ctx.fill();
        if (imgs.qr && imgs.qr.width) {
          try { ctx.drawImage(imgs.qr, PAD_X + 10, y + 6, 42, 42); } catch (e) {}
        }
        ctx.fillStyle = COLOR.ink;
        ctx.font = 'bold 13px sans-serif';
        ctx.fillText('玩伴日历', PAD_X + 62, y + 24);
        ctx.fillStyle = COLOR.sub;
        ctx.font = '11px sans-serif';
        ctx.fillText('把每一次陪伴，好好记下来', PAD_X + 62, y + 42);
        break;
      }

      default:
        break;
    }
    y += b.h;
  }
  return { drawnHeight: y, canvasHeight: CANVAS_H };
}

module.exports = {
  DESIGN_W: DESIGN_W,
  DESIGN_H: DESIGN_H,
  CANVAS_W: CANVAS_W,
  CANVAS_H: CANVAS_H,
  PAD_X: PAD_X,
  CONTENT_W: CONTENT_W,
  COLOR: COLOR,
  rpx: rpx,
  computeLayout: computeLayout,
  wrapLines: wrapLines,
  roundRect: roundRect,
  drawCoverImage: drawCoverImage,
  loadImage: loadImage,
  render: render
};
