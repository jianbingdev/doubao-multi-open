'use strict';

// 模板库数据清洗（纯函数）：主进程存盘前统一过一遍，渲染层/页面都按同一份格式用。
const MAX_TEMPLATES = 300;
const MAX_TITLE = 80;
const MAX_BODY = 20000;

function cleanStr(s, max) {
  return String(s == null ? '' : s).replace(/\r\n/g, '\n').trim().slice(0, max);
}

function sanitizeTemplates(input) {
  const out = [];
  const seen = new Set();
  const list = Array.isArray(input) ? input : [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const body = cleanStr(raw.body, MAX_BODY);
    if (!body) continue;
    let id = String(raw.id == null ? '' : raw.id).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
    if (!id) id = 'tpl-' + out.length + '-' + Date.now().toString(36);
    while (seen.has(id)) id += 'x';
    seen.add(id);
    out.push({
      id: id,
      title: cleanStr(raw.title, MAX_TITLE) || '未命名模板',
      body: body
    });
    if (out.length >= MAX_TEMPLATES) break;
  }
  return out;
}

module.exports = { sanitizeTemplates, MAX_TEMPLATES, MAX_TITLE, MAX_BODY };
