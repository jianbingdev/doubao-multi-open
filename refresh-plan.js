'use strict';

// 定时刷新空闲账号页面的挑选策略（纯函数）。
// 背景：豆包登录久了会话容易“降智”，需要定期 reload 页面换一份干净的页面状态；
// 正在使用的账号不能刷，正在搜索/跳转/生成/群发的也不能刷。
// main.js 每分钟跑一次：挑已到期、非当前使用、非忙碌、空闲够久的，最多 max 个。

const DEFAULT_MIN_IDLE_MS = 2 * 60 * 1000;   // 切走至少 2 分钟再补刷

// entries: [{ id, dueAt, inUse, busy, lastActiveAt }]
function planRefresh(entries, opts) {
  const o = opts || {};
  const now = Number.isFinite(o.now) ? o.now : Date.now();
  const minIdleMs = Number.isFinite(o.minIdleMs) ? Math.max(0, o.minIdleMs) : DEFAULT_MIN_IDLE_MS;
  const max = Number.isFinite(o.max) ? Math.max(0, Math.floor(o.max)) : 2;

  return (Array.isArray(entries) ? entries : [])
    .filter((e) => e && e.id)
    .filter((e) => Number(e.dueAt) <= now)
    .filter((e) => !e.inUse && !e.busy)
    .filter((e) => now - (Number(e.lastActiveAt) || 0) >= minIdleMs)
    .sort((a, b) => (Number(a.dueAt) || 0) - (Number(b.dueAt) || 0))
    .slice(0, max)
    .map((e) => e.id);
}

module.exports = { planRefresh, DEFAULT_MIN_IDLE_MS };
