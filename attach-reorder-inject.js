// 待发送图片拖动换序（v4.2.9）
// 豆包没有提供附件排序接口：附件顺序由页面内部 store 决定，只改 DOM 会被还原，
// 也不会影响真正发出去的顺序。这里采用「删除 + 重新添加」：
// 拖动后只删掉要移动的那几张，再按新顺序走图片选择通道重新加回去，
// 代价是被移动的图片会重新上传一次。
// 由 member-preload.js 注入；window.__dbPlanReorder 由 member-preload 注入。
(() => {
  if (window.__DB_ATTACH_SORT__) return;
  const planReorder = window.__dbPlanReorder;
  if (typeof planReorder !== 'function') return;

  const STATE = {
    active: true,
    busy: false,
    drag: null,
    decorateTimer: 0,
    toastEl: null,
    toastTimer: 0,
    cards: [],
    files: null,
    ready: false
  };
  window.__DB_ATTACH_SORT__ = STATE;

  function toast(text, ms) {
    let el = STATE.toastEl;
    if (!el || !el.isConnected) {
      el = document.createElement('div');
      el.id = '__db_attach_toast';
      Object.assign(el.style, {
        position: 'fixed', left: '50%', bottom: '120px', transform: 'translateX(-50%)',
        zIndex: '2147483205', background: 'rgba(29,29,31,.92)', color: '#fff',
        fontSize: '12px', lineHeight: '1.45', padding: '8px 14px', borderRadius: '8px',
        maxWidth: '80vw', boxShadow: '0 6px 24px rgba(0,0,0,.25)',
        pointerEvents: 'none', opacity: '0', transition: 'opacity .15s'
      });
      document.body.appendChild(el);
      STATE.toastEl = el;
    }
    el.textContent = text;
    el.style.opacity = '1';
    clearTimeout(STATE.toastTimer);
    if (ms !== 0) {
      STATE.toastTimer = setTimeout(() => { el.style.opacity = '0'; }, ms || 2400);
    }
  }

  function editorRect() {
    const ed = document.querySelector('[contenteditable="true"]');
    if (!ed) return null;
    const r = ed.getBoundingClientRect();
    return (r.width && r.height) ? r : null;
  }

  // 待发送附件的缩略卡片：图片 + 隐藏的删除按钮，紧挨在输入框上方
  function scanCards(edr) {
    if (!edr) return [];
    const out = [];
    const svgs = document.querySelectorAll('svg[aria-label="delete"]');
    for (const svg of svgs) {
      const card = svg.closest('div[class*="card-i_"]');
      if (!card || !card.isConnected) continue;
      if (!card.querySelector('[data-testid="mdbox_image"]')) continue;
      const r = card.getBoundingClientRect();
      if (r.width < 30 || r.width > 90 || r.height < 30 || r.height > 90) continue;
      if (r.bottom > edr.top + 2 || r.top < edr.top - 360) continue;
      if (out.indexOf(card) < 0) out.push(card);
    }
    return out;
  }

  // 按 localKey 把卡片和本地 File/文件名对上：
  // 「追问」带进来的引用图有时没有本地 File，或卡片顺序和状态数组不完全一致，
  // 所以这里不要求数组等长，缺 File 的项在真正重排前再用缩略图字节补。
  function readPack(cards) {
    if (cards.length < 2) return null;
    const thumb = cards[0].querySelector('[data-testid="mdbox_image"]');
    if (!thumb) return null;
    const fk = Object.keys(thumb).find((k) => k.indexOf('__reactFiber$') === 0);
    if (!fk) return null;
    const fileMap = new Map();
    const nameMap = new Map();
    let f = thumb[fk];
    for (let depth = 0; depth < 80 && f; depth++) {
      let h = f.memoizedState;
      let hi = 0;
      while (h && hi < 30) {
        const ms = h.memoizedState;
        if (Array.isArray(ms) && ms.length && ms.every((x) =>
          x && typeof x === 'object' && typeof x.localKey === 'string')) {
          for (const x of ms) {
            if (x.file instanceof File) fileMap.set(x.localKey, x.file);
            if (x.fileName) nameMap.set(x.localKey, x.fileName);
          }
        }
        h = h.next;
        hi++;
      }
      f = f.return;
    }

    const keys = [];
    const names = [];
    const files = [];
    for (const card of cards) {
      const a = attachmentOf(card);
      if (!a || a.type !== 'image') return null;
      keys.push(a.key);
      names.push(nameMap.get(a.key) || card.getAttribute('aria-label') || 'image.png');
      files.push(fileMap.get(a.key) || null);
    }
    return { keys, names, files };
  }

  async function fileFromCard(card, name) {
    const img = card && card.querySelector('img.image-Q7dBqW');
    if (!img || !img.src) return null;
    let blob = null;
    try {
      const r = await fetch(img.src, { credentials: 'omit' });
      if (r.ok) blob = await r.blob();
    } catch (e) {}
    if (!blob || !blob.size) {
      try {
        const cv = document.createElement('canvas');
        cv.width = img.naturalWidth || img.width || 64;
        cv.height = img.naturalHeight || img.height || 64;
        cv.getContext('2d').drawImage(img, 0, 0);
        blob = await new Promise((res) => cv.toBlob(res, 'image/png'));
      } catch (e) {}
    }
    if (!blob || !blob.size) return null;
    return new File([blob], name || 'image.png', { type: blob.type || 'image/png' });
  }

  function decorate() {
    if (STATE.drag) return;
    const edr = editorRect();
    if (!edr) return;
    const cards = scanCards(edr);
    const pack = readPack(cards);
    STATE.cards = cards;
    STATE.files = pack;
    STATE.ready = !!pack;
    for (const card of cards) {
      card.style.cursor = pack ? 'grab' : '';
      if (pack) {
        if (!card.dataset.dbSortTitle) {
          card.dataset.dbOrigTitle = card.getAttribute('title') || '';
          card.dataset.dbSortTitle = '1';
        }
        card.title = '拖动可调整发送顺序';
      } else if (card.dataset.dbSortTitle) {
        card.title = card.dataset.dbOrigTitle || '';
        delete card.dataset.dbSortTitle;
        delete card.dataset.dbOrigTitle;
      }
    }
  }

  function waitFor(fn, timeout) {
    return new Promise((resolve) => {
      const t0 = Date.now();
      const tick = () => {
        let ok = false;
        try { ok = !!fn(); } catch (e) {}
        if (ok) return resolve(true);
        if (Date.now() - t0 > timeout) return resolve(false);
        setTimeout(tick, 60);
      };
      tick();
    });
  }

  function scrollerOf(el) {
    let n = el && el.parentElement;
    while (n && n !== document.body) {
      try {
        if (n.scrollWidth > n.clientWidth + 4) {
          const ox = getComputedStyle(n).overflowX;
          if (ox === 'auto' || ox === 'scroll') return n;
        }
      } catch (e) {}
      n = n.parentElement;
    }
    return null;
  }

  function cleanupDrag(d) {
    clearInterval(d.timer);
    window.removeEventListener('pointermove', onMove, true);
    window.removeEventListener('pointerup', onUp, true);
    window.removeEventListener('pointercancel', onCancel, true);
    try { if (d.card) d.card.style.opacity = ''; } catch (e) {}
    try { if (d.ghost && d.ghost.parentNode) d.ghost.parentNode.removeChild(d.ghost); } catch (e) {}
    try { if (d.marker && d.marker.parentNode) d.marker.parentNode.removeChild(d.marker); } catch (e) {}
    try { document.body.style.userSelect = d.prevSelect || ''; } catch (e) {}
    if (d.suppress) {
      setTimeout(() => { try { document.removeEventListener('click', d.suppress, true); } catch (e) {} }, 300);
    }
  }

  function startDrag(d, e) {
    d.active = true;
    d.cards = STATE.cards.slice();
    d.files = STATE.files;
    d.n = d.cards.length;
    d.lastX = e.clientX;
    const r = d.card.getBoundingClientRect();
    d.w = r.width;
    d.h = r.height;
    d.scroller = scrollerOf(d.card);

    const ghost = d.card.cloneNode(true);
    ghost.removeAttribute('id');
    Object.assign(ghost.style, {
      position: 'fixed', left: '0px', top: '0px', width: Math.round(r.width) + 'px',
      height: Math.round(r.height) + 'px', margin: '0', pointerEvents: 'none',
      zIndex: '2147483206', opacity: '.95', borderRadius: '8px', overflow: 'hidden',
      boxShadow: '0 8px 24px rgba(0,0,0,.28)'
    });
    document.body.appendChild(ghost);
    d.ghost = ghost;

    const marker = document.createElement('div');
    Object.assign(marker.style, {
      position: 'fixed', width: '3px', height: Math.round(r.height) + 'px',
      background: '#1d63d8', borderRadius: '2px', zIndex: '2147483207',
      pointerEvents: 'none', display: 'none', boxShadow: '0 0 0 1px rgba(255,255,255,.8)'
    });
    document.body.appendChild(marker);
    d.marker = marker;

    d.prevSelect = document.body.style.userSelect;
    document.body.style.userSelect = 'none';
    d.card.style.opacity = '.35';

    d.suppress = (ev) => { ev.preventDefault(); ev.stopPropagation(); };
    document.addEventListener('click', d.suppress, true);

    d.timer = setInterval(() => {
      autoScroll(d);
      updateMarker(d, d.lastX);
    }, 90);
  }

  function autoScroll(d) {
    if (!d.scroller) return;
    const sr = d.scroller.getBoundingClientRect();
    if (!sr.width) return;
    if (d.lastX < sr.left + 24) d.scroller.scrollLeft -= 12;
    else if (d.lastX > sr.right - 24) d.scroller.scrollLeft += 12;
  }

  function updateMarker(d, x) {
    const cs = d.cards;
    if (!cs.length) return;
    let gap = cs.length;
    for (let i = 0; i < cs.length; i++) {
      const r = cs[i].getBoundingClientRect();
      if (!r.width) continue;
      if (x < r.left + r.width / 2) { gap = i; break; }
    }
    const to = Math.max(0, Math.min(cs.length - 1, d.idx < gap ? gap - 1 : gap));
    d.target = to;
    const first = cs[0].getBoundingClientRect();
    const last = cs[cs.length - 1].getBoundingClientRect();
    let mx;
    if (gap <= 0) mx = first.left - 4;
    else if (gap >= cs.length) mx = last.right + 2;
    else mx = cs[gap].getBoundingClientRect().left - 4;
    const top = first.top;
    d.marker.style.left = Math.round(mx) + 'px';
    d.marker.style.top = Math.round(top) + 'px';
    d.marker.style.height = Math.round(first.height) + 'px';
    d.marker.style.display = 'block';
  }

  function onDown(e) {
    if (STATE.busy || e.button !== 0) return;
    if (e.pointerType === 'touch') return;
    const card = e.target && e.target.closest ? e.target.closest('div[class*="card-i_"]') : null;
    if (!card) return;
    decorate();
    if (!STATE.ready || STATE.cards.indexOf(card) < 0) return;
    STATE.drag = {
      card: card,
      idx: STATE.cards.indexOf(card),
      id: e.pointerId,
      x0: e.clientX,
      y0: e.clientY,
      active: false,
      target: STATE.cards.indexOf(card)
    };
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onCancel, true);
  }

  function onMove(e) {
    const d = STATE.drag;
    if (!d || e.pointerId !== d.id) return;
    if (!d.active) {
      if (Math.hypot(e.clientX - d.x0, e.clientY - d.y0) < 6) return;
      startDrag(d, e);
    }
    e.preventDefault();
    d.lastX = e.clientX;
    const w = d.w || 54;
    const h = d.h || 54;
    d.ghost.style.left = Math.round(e.clientX - w / 2) + 'px';
    d.ghost.style.top = Math.round(e.clientY - h / 2) + 'px';
    updateMarker(d, e.clientX);
  }

  function onUp(e) {
    const d = STATE.drag;
    if (!d || e.pointerId !== d.id) return;
    STATE.drag = null;
    if (d.active) {
      cleanupDrag(d);
      if (d.target !== d.idx) {
        const cards = d.cards;
        const files = d.files;
        const from = d.idx;
        const to = d.target;
        STATE.busy = true;
        // 拖完浏览器还会补一个 click，必须等它被 suppress 掉、监听器移除后再操作，
        // 否则删除按钮的点击会被一起拦截
        setTimeout(() => applyReorder(cards, files, from, to), 380);
      }
    } else {
      cleanupDrag(d);
    }
  }

  function onCancel(e) {
    const d = STATE.drag;
    if (!d || e.pointerId !== d.id) return;
    STATE.drag = null;
    cleanupDrag(d);
  }

  // 找当前输入区的图片上传入口。工作页没有文件输入，后面会回退到“粘贴图片”。
  function changeInput() {
    const ed = document.querySelector('[contenteditable="true"]');
    const list = Array.from(document.querySelectorAll('input[type="file"]')).filter((x) => !x.disabled);
    const near = (x) => {
      if (!ed) return false;
      let p = x.parentElement;
      for (let i = 0; i < 10 && p; i++) {
        if (p.contains(ed)) return true;
        p = p.parentElement;
      }
      return false;
    };
    const scored = list.map((x) => {
      const a = String(x.accept || '').toLowerCase();
      const s = (a.indexOf('.png') >= 0 || a.indexOf('image') >= 0) ? 3 : (!a.trim() ? 2 : 1);
      return { x, s, near: near(x) };
    }).filter((o) => o.near || list.length === 1);
    scored.sort((a, b) => b.s - a.s);
    return scored.length ? scored[0].x : null;
  }

  // 工作页没文件输入时，把图片作为粘贴内容交给编辑器
  function pasteFiles(files) {
    const ed = document.querySelector('[contenteditable="true"]');
    if (!ed) return false;
    try {
      const dt = new DataTransfer();
      files.forEach((f) => dt.items.add(f));
      const ev = new ClipboardEvent('paste', {
        clipboardData: dt, bubbles: true, cancelable: true, composed: true
      });
      ed.dispatchEvent(ev);
      return true;
    } catch (e) {
      return false;
    }
  }

  function countCards() {
    return scanCards(editorRect()).length;
  }

  function hasKey(key) {
    return scanCards(editorRect()).some((c) => {
      const a = attachmentOf(c);
      return a && a.key === key;
    });
  }

  async function addAttachments(files, baseCount) {
    const target = baseCount + files.length;
    const input = changeInput();
    if (input) {
      try {
        const dt = new DataTransfer();
        files.forEach((f) => dt.items.add(f));
        input.files = dt.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
        if (await waitFor(() => countCards() >= target, 12000)) return true;
      } catch (e) {}
    }
    if (pasteFiles(files)) {
      if (await waitFor(() => countCards() >= target, 15000)) return true;
    }
    return false;
  }

  // 添加失败时清掉可能已经新增的副本，尽量恢复到操作前
  async function removeNewKeys(originalKeys, baseCount) {
    const keep = new Set(originalKeys);
    const t0 = Date.now();
    while (Date.now() - t0 < 25000) {
      const cur = scanCards(editorRect());
      if (cur.length <= baseCount) return;
      let target = null;
      for (const card of cur) {
        const a = attachmentOf(card);
        if (a && !keep.has(a.key)) { target = a; break; }
      }
      if (!target) return;
      target.del();
      await waitFor(() => !hasKey(target.key), 8000);
    }
  }

  // 从缩略图往上找该附件组件上的 onDelete 和 localKey
  function attachmentOf(card) {
    const thumb = card && card.querySelector('[data-testid="mdbox_image"]');
    if (!thumb) return null;
    const fk = Object.keys(thumb).find((k) => k.indexOf('__reactFiber$') === 0);
    if (!fk) return null;
    let f = thumb[fk];
    for (let depth = 0; depth < 30 && f; depth++) {
      const p = f.memoizedProps;
      if (p && typeof p.onDelete === 'function' && p.attachmentState && p.attachmentState.localKey) {
        return { key: p.attachmentState.localKey, type: p.attachmentState.type || 'image', del: p.onDelete };
      }
      f = f.return;
    }
    return null;
  }

  function deleteByKey(key) {
    const cur = scanCards(editorRect());
    for (const card of cur) {
      const a = attachmentOf(card);
      if (a && a.key === key) { a.del(); return true; }
    }
    return false;
  }

  async function applyReorder(cards, pack, from, to) {
    const plan = planReorder(cards.length, from, to);
    if (!plan || !pack) { STATE.busy = false; return; }
    STATE.busy = true;
    toast('正在调整顺序，被移动的图片会重新添加一次…', 0);
    const total = cards.length;
    const originalKeys = pack.keys.slice();
    try {
      // 引用图可能没有本地 File：先从缩略图取字节补一份
      const files = pack.files.slice();
      for (const i of plan.readdOrder) {
        if (!files[i]) files[i] = await fileFromCard(cards[i], pack.names[i]);
      }
      if (plan.readdOrder.some((i) => !files[i])) {
        throw new Error('有图片读取不到，不能调整顺序');
      }

      // 先把新顺序的图片加进来，确认成功后再删旧图：
      // 工作页没有文件输入时旧逻辑会把原图删掉再报错，这里不会再丢图。
      const addList = plan.readdOrder.map((i) => files[i]);
      const added = await addAttachments(addList, total);
      if (!added) {
        await removeNewKeys(originalKeys, total);
        throw new Error('当前页面没有接受新的图片，已保留原顺序');
      }

      // 新图按新顺序追加在末尾，删掉旧的这批即可
      for (const orig of plan.deleteOriginal.slice().sort((a, b) => b - a)) {
        const key = originalKeys[orig];
        if (deleteByKey(key)) await waitFor(() => !hasKey(key), 12000);
      }
      const removed = await waitFor(
        () => plan.deleteOriginal.every((i) => !hasKey(originalKeys[i])),
        20000
      );
      if (!removed) throw new Error('旧图片没有完全移除，请手动检查');

      const done = await waitFor(() => countCards() === total, 20000);
      if (done) toast('顺序已更新', 2200);
      else toast('顺序已更新，上传完成后会自动到位', 3200);
    } catch (err) {
      toast('调整顺序失败：' + (err && err.message ? err.message : err), 4200);
    } finally {
      STATE.busy = false;
      setTimeout(decorate, 200);
    }
  }

  document.addEventListener('pointerdown', onDown, true);

  const SORT_SELECTOR = '[data-testid="mdbox_image"],svg[aria-label="delete"],input[type="file"],[contenteditable="true"]';
  function nodeRelevant(n) {
    if (!n || n.nodeType !== 1) return false;
    if (n.matches && n.matches(SORT_SELECTOR)) return true;
    return !!(n.querySelector && n.querySelector(SORT_SELECTOR));
  }
  // 只对“和附件/输入框有关”的 DOM 变化重新扫描；豆包流式输出文字不再触发
  const mo = new MutationObserver((records) => {
    if (STATE.drag || STATE.busy || STATE.decorateTimer) return;
    let relevant = false;
    for (const rec of records) {
      for (const n of rec.addedNodes) if (nodeRelevant(n)) { relevant = true; break; }
      if (relevant) break;
      for (const n of rec.removedNodes) if (nodeRelevant(n)) { relevant = true; break; }
      if (relevant) break;
    }
    if (!relevant) return;
    STATE.decorateTimer = setTimeout(() => {
      STATE.decorateTimer = 0;
      decorate();
    }, 300);
  });
  try { mo.observe(document.body, { childList: true, subtree: true }); } catch (e) {}

  decorate();
  setTimeout(decorate, 1200);
  // 豆包新增附件不一定产生可识别的 DOM 变化；定时轻量兜底，保证抓手/提示能自动出现
  setInterval(() => {
    if (!STATE.drag && !STATE.busy) decorate();
  }, 3000);
})();
