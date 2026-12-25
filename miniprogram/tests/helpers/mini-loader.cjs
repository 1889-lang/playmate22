/**
 * 测试用极小 CommonJS 加载器（用于加载小程序 utils 真实实现）
 *
 * 小程序 utils 是 CommonJS，但仓库根 package.json 是 ESM，
 * 因此测试里用 new Function 按 CommonJS 语义执行，并按需注入 wx 桩。
 */
const fs = require('node:fs');
const path = require('node:path');

function createLoader(wxImpl, overrides) {
  const cache = new Map();
  const stubs = overrides || {};

  function load(file) {
    const abs = path.resolve(file);
    if (Object.prototype.hasOwnProperty.call(stubs, abs)) return stubs[abs];
    if (cache.has(abs)) return cache.get(abs).exports;

    const mod = { exports: {} };
    cache.set(abs, mod);
    const code = fs.readFileSync(abs, 'utf8');
    const fn = new Function('module', 'exports', 'require', 'wx', code);
    const dir = path.dirname(abs);

    function req(request) {
      if (!request.startsWith('.')) return require(request);
      let target = path.resolve(dir, request);
      if (fs.existsSync(target) && fs.statSync(target).isFile()) return load(target);
      if (fs.existsSync(target + '.js')) return load(target + '.js');
      if (fs.existsSync(path.join(target, 'index.js'))) return load(path.join(target, 'index.js'));
      throw new Error('无法解析模块: ' + request + ' (from ' + dir + ')');
    }

    fn(mod, mod.exports, req, wxImpl);
    return mod.exports;
  }

  return load;
}

module.exports = { createLoader };
