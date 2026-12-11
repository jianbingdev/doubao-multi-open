'use strict';
// 分享链接校验：只允许豆包自己的对话/分享页，避免把账号视图导航到外部站点。
const MAX_LEN = 2000;

function normalizeShareLink(input) {
  let s = String(input == null ? '' : input).trim();
  if (!s) return { ok: false, error: '请粘贴豆包分享链接' };
  if (s.length > MAX_LEN) return { ok: false, error: '链接太长' };
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = 'https://' + s;

  let u;
  try { u = new URL(s); } catch (e) { return { ok: false, error: '链接格式不正确' }; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    return { ok: false, error: '只支持 http/https 链接' };
  }
  const host = u.hostname.toLowerCase();
  if (host !== 'www.doubao.com' && host !== 'doubao.com') {
    return { ok: false, error: '只支持豆包官方链接（doubao.com）' };
  }
  if (!/^\/(thread|chat)(\/|$)/.test(u.pathname)) {
    return { ok: false, error: '只支持豆包对话或分享链接（/thread/ 或 /chat/）' };
  }

  u.protocol = 'https:';
  u.username = '';
  u.password = '';
  return { ok: true, url: u.toString() };
}

module.exports = { normalizeShareLink, MAX_LEN };
