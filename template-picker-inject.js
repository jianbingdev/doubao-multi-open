// 输入框模板库 —— 注入到豆包页面主世界（v4.2.9）
// 由 member-preload.js 注入。点进豆包输入框后，输入框左侧出现「模」图标；
// 点图标弹出模板列表，点模板把文字插到当前光标/选区。
// 模板数据存在主进程 userdata\templates.json，这里只负责显示和插入。
(() => {
  if (window.__DB_TPL__) return;
  const S = {
    enabled: false,
    templates: [],
    icon: null,
    panel: null,
    editor: null,
    savedRange: null,
    active: false,
    panelOpen: false,
    reqPending: false,
    lastFetch: 0,
    results: [],
    selected: 0,
    query: '',
    formOpen: false,
    savePending: false,
    saveToken: '',
    pendingTitle: '',
    pendingAction: ''
  };
  window.__DB_TPL__ = S;
  let statusTimer = 0;
  let ctxEl = null;
  let ctxTarget = null;
  let ctxTimer = 0;
  let ctxConfirm = false;

  const send = (obj) => {
    try { window.postMessage(JSON.stringify(obj), '*'); } catch (e) {}
  };
  const css = (el, o) => Object.assign(el.style, o);

  function getEditor() {
    if (S.editor && S.editor.isConnected) return S.editor;
    try { S.editor = document.querySelector('[contenteditable="true"]'); } catch (e) { S.editor = null; }
    return S.editor;
  }

  function frameOf(ed) {
    try {
      return ed.closest('[class*="rounded-dbx"], .guidance-input-surface, .guidance-input-content, .guidance-input-editor-viewport') || ed;
    } catch (e) { return ed; }
  }

  function saveSelection() {
    const ed = getEditor();
    if (!ed) return;
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return;
    const r = sel.getRangeAt(0);
    if (ed.contains(r.commonAncestorContainer)) S.savedRange = r.cloneRange();
  }

  function requestConfig(force) {
    if (S.reqPending) return;
    if (!force && Date.now() - S.lastFetch < 2500) return;
    S.reqPending = true;
    send({ __dbTpl: 'get' });
    setTimeout(() => { S.reqPending = false; }, 1500);
  }

  function ensureIcon() {
    if (S.icon && document.body.contains(S.icon)) return S.icon;
    const b = document.createElement('button');
    b.type = 'button';
    b.id = '__db_tpl_btn';
    b.title = '插入模板';
    b.textContent = '模';
    css(b, {
      position: 'fixed', display: 'none', width: '24px', height: '24px',
      padding: '0', border: '1px solid rgba(0,0,0,.14)', borderRadius: '8px',
      background: 'rgba(255,255,255,.95)', color: '#4b4b52', cursor: 'pointer',
      font: '600 12px/22px -apple-system,"Microsoft YaHei",sans-serif',
      textAlign: 'center', zIndex: '2147483200', boxShadow: '0 2px 8px rgba(0,0,0,.16)',
      userSelect: 'none'
    });
    b.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); }, true);
    b.addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation();
      saveSelection();
      if (S.panelOpen) closePanel(); else openPanel();
    });
    document.body.appendChild(b);
    S.icon = b;
    return b;
  }

  function ensurePanel() {
    if (S.panel && document.body.contains(S.panel)) return S.panel;
    const p = document.createElement('div');
    p.id = '__db_tpl_panel';
    css(p, {
      position: 'fixed', display: 'none', width: '300px', boxSizing: 'border-box',
      background: '#fff', border: '1px solid #e5e5ea', borderRadius: '10px',
      boxShadow: '0 10px 32px rgba(0,0,0,.2)', zIndex: '2147483201',
      font: '12px/1.4 -apple-system,"Microsoft YaHei",sans-serif', overflow: 'hidden'
    });

    const head = document.createElement('div');
    head.id = '__db_tpl_head';
    css(head, { padding: '7px 8px 6px', borderBottom: '1px solid #f0f0f3' });
    const row = document.createElement('div');
    css(row, { display: 'flex', gap: '6px', alignItems: 'center' });
    const input = document.createElement('input');
    input.id = '__db_tpl_search';
    input.type = 'text';
    input.placeholder = '搜索模板…';
    css(input, {
      flex: '1 1 auto', minWidth: '0', boxSizing: 'border-box', padding: '4px 7px',
      border: '1px solid #dcdce3', borderRadius: '6px', fontSize: '12px',
      outline: 'none', color: '#333'
    });
    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.id = '__db_tpl_add';
    addBtn.title = '新增模板';
    addBtn.textContent = '+';
    css(addBtn, {
      flex: '0 0 auto', width: '26px', height: '26px', padding: '0',
      border: '1px solid #dcdce3', borderRadius: '6px', background: '#fff',
      color: '#4b4b52', cursor: 'pointer',
      font: '600 16px/23px -apple-system,"Microsoft YaHei",sans-serif',
      textAlign: 'center'
    });
    addBtn.addEventListener('mousedown', (e) => e.preventDefault());
    addBtn.addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation();
      saveSelection();
      openAddForm();
    });
    row.appendChild(input);
    row.appendChild(addBtn);
    head.appendChild(row);

    const status = document.createElement('div');
    status.id = '__db_tpl_status';
    css(status, {
      display: 'none', padding: '3px 9px', background: '#f2fbf4', color: '#2f7a46',
      fontSize: '11px', borderBottom: '1px solid #e8f5ec'
    });

    const list = document.createElement('div');
    list.id = '__db_tpl_list';
    css(list, { maxHeight: '224px', overflowY: 'auto' });

    const form = document.createElement('div');
    form.id = '__db_tpl_form';
    css(form, { display: 'none', padding: '8px' });
    const formTitle = document.createElement('div');
    formTitle.textContent = '新增模板';
    css(formTitle, { fontWeight: '600', color: '#1d1d1f', marginBottom: '6px' });
    const name = document.createElement('input');
    name.id = '__db_tpl_name';
    name.type = 'text';
    name.placeholder = '模板名称（可选）';
    name.maxLength = 80;
    css(name, {
      width: '100%', boxSizing: 'border-box', padding: '4px 7px', marginBottom: '5px',
      border: '1px solid #dcdce3', borderRadius: '6px', fontSize: '12px',
      outline: 'none', color: '#333'
    });
    const body = document.createElement('textarea');
    body.id = '__db_tpl_body';
    body.placeholder = '模板内容…（Ctrl+Enter 保存）';
    body.rows = 5;
    css(body, {
      width: '100%', boxSizing: 'border-box', height: '82px', resize: 'vertical',
      padding: '5px 7px', border: '1px solid #dcdce3', borderRadius: '6px',
      fontSize: '12px', lineHeight: '1.5', outline: 'none', color: '#333',
      fontFamily: 'inherit'
    });
    const foot = document.createElement('div');
    css(foot, { display: 'flex', alignItems: 'center', gap: '6px', marginTop: '6px' });
    const hint = document.createElement('span');
    hint.id = '__db_tpl_hint';
    css(hint, {
      flex: '1 1 auto', minWidth: '0', color: '#c0392b', fontSize: '11px',
      overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap'
    });
    const btnCss = {
      flex: '0 0 auto', padding: '5px 12px', borderRadius: '7px', fontSize: '12px',
      cursor: 'pointer', background: '#fff', border: '1px solid #dcdce3', color: '#4b4b52'
    };
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = '取消';
    css(cancel, btnCss);
    const save = document.createElement('button');
    save.type = 'button';
    save.textContent = '保存';
    css(save, Object.assign({}, btnCss, {
      border: '1px solid #2b5cd9', background: '#2b5cd9', color: '#fff'
    }));
    foot.appendChild(hint);
    foot.appendChild(cancel);
    foot.appendChild(save);
    form.appendChild(formTitle);
    form.appendChild(name);
    form.appendChild(body);
    form.appendChild(foot);

    p.appendChild(head);
    p.appendChild(status);
    p.appendChild(list);
    p.appendChild(form);
    p.addEventListener('mousedown', (e) => e.stopPropagation());
    document.body.appendChild(p);
    S.panel = p;

    input.addEventListener('input', () => {
      S.query = input.value || '';
      renderList();
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); closePanel(); }
      else if (e.key === 'ArrowDown') { e.preventDefault(); moveSel(1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); moveSel(-1); }
      else if (e.key === 'Enter') {
        e.preventDefault();
        const item = S.results[S.selected];
        if (item) insertTemplate(item.body);
      }
    });
    [name, body].forEach((el) => {
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') { e.preventDefault(); closeAddForm(); }
        else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          submitAdd();
        }
      });
    });
    cancel.addEventListener('mousedown', (e) => e.preventDefault());
    cancel.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); closeAddForm(); });
    save.addEventListener('mousedown', (e) => e.preventDefault());
    save.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); submitAdd(); });
    return p;
  }

  function filtered() {
    const q = String(S.query || '').trim().toLowerCase();
    if (!q) return S.templates.slice();
    return S.templates.filter((t) =>
      String(t.title || '').toLowerCase().includes(q) ||
      String(t.body || '').toLowerCase().includes(q));
  }

  function renderList() {
    if (!S.panel) return;
    const list = S.panel.querySelector('#__db_tpl_list');
    list.innerHTML = '';
    S.results = filtered();
    if (!S.results.length) {
      const d = document.createElement('div');
      css(d, {
        padding: S.templates.length ? '16px 12px' : '14px 12px 2px',
        color: '#86868b', textAlign: 'center', lineHeight: '1.6', fontSize: '11px'
      });
      d.textContent = S.templates.length
        ? '没有匹配的模板'
        : '还没有模板，直接在这里添加';
      list.appendChild(d);
      if (!S.templates.length) {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = '＋ 新增模板';
        css(b, {
          display: 'block', margin: '8px auto 16px', padding: '6px 14px',
          border: '1px solid #d6e0ff', borderRadius: '8px', background: '#f2f5ff',
          color: '#2b5cd9', fontSize: '12px', cursor: 'pointer'
        });
        b.addEventListener('mousedown', (e) => e.preventDefault());
        b.addEventListener('click', (e) => {
          e.preventDefault(); e.stopPropagation();
          saveSelection();
          openAddForm();
        });
        list.appendChild(b);
      }
      return;
    }
    if (S.selected >= S.results.length) S.selected = 0;
    S.results.forEach((t, i) => {
      const row = document.createElement('div');
      row.dataset.idx = String(i);
      row.title = String(t.title || '未命名模板') + '\n' + String(t.body || '');
      css(row, {
        padding: '4px 9px', cursor: 'pointer', borderBottom: '1px solid #f4f4f6',
        background: i === S.selected ? '#f2f5ff' : '#fff',
        display: 'flex', alignItems: 'baseline', gap: '5px',
        lineHeight: '18px', overflow: 'hidden'
      });
      const title = document.createElement('div');
      title.textContent = t.title || '未命名模板';
      css(title, {
        flex: '0 0 auto', maxWidth: '60%', color: '#1d1d1f', fontWeight: '600',
        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap'
      });
      const preview = document.createElement('div');
      const pv = String(t.body || '').replace(/\s+/g, ' ').trim();
      preview.textContent = pv ? '· ' + pv : '';
      css(preview, {
        flex: '1 1 0', minWidth: '0', color: '#86868b', fontSize: '11px',
        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap'
      });
      row.appendChild(title);
      row.appendChild(preview);
      row.addEventListener('mousedown', (e) => e.preventDefault());
      row.addEventListener('click', (e) => {
        e.preventDefault(); e.stopPropagation();
        insertTemplate(t.body);
      });
      row.addEventListener('contextmenu', (e) => {
        e.preventDefault(); e.stopPropagation();
        openCtx(t, e.clientX, e.clientY);
      });
      list.appendChild(row);
    });
  }

  function moveSel(d) {
    if (!S.results.length) return;
    S.selected = (S.selected + d + S.results.length) % S.results.length;
    renderList();
    const el = S.panel.querySelector('[data-idx="' + S.selected + '"]');
    try { el.scrollIntoView({ block: 'nearest' }); } catch (e) {}
  }

  function setFormOpen(open) {
    S.formOpen = !!open;
    if (!S.panel) return;
    const head = S.panel.querySelector('#__db_tpl_head');
    const list = S.panel.querySelector('#__db_tpl_list');
    const form = S.panel.querySelector('#__db_tpl_form');
    if (head) head.style.display = open ? 'none' : '';
    if (list) list.style.display = open ? 'none' : '';
    if (form) form.style.display = open ? 'block' : 'none';
    S.panel.style.overflowY = open ? 'auto' : 'hidden';
  }

  function openAddForm() {
    if (!S.enabled) return;
    ensurePanel();
    closeCtx();
    const name = S.panel.querySelector('#__db_tpl_name');
    const body = S.panel.querySelector('#__db_tpl_body');
    const hint = S.panel.querySelector('#__db_tpl_hint');
    if (name) name.value = '';
    if (body) body.value = '';
    if (hint) {
      hint.textContent = '';
      hint.style.color = '#c0392b';
    }
    S.panel.style.display = 'block';
    setFormOpen(true);
    place();
    try { (body || name).focus({ preventScroll: true }); } catch (e) {}
  }

  function closeAddForm() {
    if (!S.panel) return;
    S.savePending = false;
    setFormOpen(false);
    renderList();
    place();
    try { S.panel.querySelector('#__db_tpl_search').focus({ preventScroll: true }); } catch (e) {}
  }

  function showStatus(text, isError) {
    const el = S.panel && S.panel.querySelector('#__db_tpl_status');
    if (!el || !text) return;
    el.textContent = text;
    el.style.display = 'block';
    el.style.color = isError ? '#c0392b' : '#2f7a46';
    el.style.background = isError ? '#fdf0ee' : '#f2fbf4';
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => { el.style.display = 'none'; }, 2600);
  }

  function closeCtx() {
    clearTimeout(ctxTimer);
    ctxConfirm = false;
    ctxTarget = null;
    if (ctxEl && ctxEl.parentNode) ctxEl.parentNode.removeChild(ctxEl);
    ctxEl = null;
  }

  function deleteTemplate(t) {
    if (!t || S.savePending) return;
    const list = S.templates.filter((x) => x && x.id !== t.id);
    S.pendingTitle = t.title || '未命名模板';
    S.pendingAction = 'delete';
    S.saveToken = 'del-' + Date.now() + Math.random().toString(36).slice(2, 6);
    S.savePending = true;
    closeCtx();
    send({ __dbTpl: 'save', token: S.saveToken, templates: list });
    setTimeout(() => {
      if (!S.savePending || S.pendingAction !== 'delete') return;
      S.savePending = false;
      showStatus('删除失败，请重试', true);
    }, 8000);
  }

  function openCtx(t, x, y) {
    if (!t || S.savePending) return;
    closeCtx();
    const m = document.createElement('div');
    m.id = '__db_tpl_ctx';
    css(m, {
      position: 'fixed', minWidth: '116px', padding: '4px',
      background: '#fff', border: '1px solid #e2e2e8', borderRadius: '8px',
      boxShadow: '0 8px 24px rgba(0,0,0,.18)', zIndex: '2147483203',
      font: '12px/1.4 -apple-system,"Microsoft YaHei",sans-serif'
    });
    const del = document.createElement('div');
    del.dataset.act = 'del';
    del.textContent = '删除模板';
    css(del, {
      padding: '6px 10px', borderRadius: '5px', color: '#c0392b',
      cursor: 'pointer', whiteSpace: 'nowrap', userSelect: 'none'
    });
    del.addEventListener('mouseenter', () => { if (!ctxConfirm) del.style.background = '#fdf0ee'; });
    del.addEventListener('mouseleave', () => { if (!ctxConfirm) del.style.background = 'transparent'; });
    del.addEventListener('mousedown', (e) => e.preventDefault());
    del.addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation();
      if (!ctxConfirm) {
        ctxConfirm = true;
        del.textContent = '确认删除？';
        del.style.background = '#fdf0ee';
        clearTimeout(ctxTimer);
        ctxTimer = setTimeout(() => {
          ctxConfirm = false;
          del.textContent = '删除模板';
          del.style.background = 'transparent';
        }, 3000);
        return;
      }
      deleteTemplate(ctxTarget);
    });
    m.appendChild(del);
    document.body.appendChild(m);
    const r = m.getBoundingClientRect();
    m.style.left = Math.max(6, Math.min(window.innerWidth - r.width - 6, x)) + 'px';
    m.style.top = Math.max(6, Math.min(window.innerHeight - r.height - 6, y)) + 'px';
    ctxEl = m;
    ctxTarget = t;
    ctxConfirm = false;
  }

  function submitAdd() {
    if (!S.panel || S.savePending) return;
    const name = S.panel.querySelector('#__db_tpl_name');
    const body = S.panel.querySelector('#__db_tpl_body');
    const hint = S.panel.querySelector('#__db_tpl_hint');
    const text = String((body && body.value) || '').replace(/\r\n/g, '\n').trim();
    if (!text) {
      if (hint) { hint.textContent = '模板内容不能为空'; hint.style.color = '#c0392b'; }
      try { body.focus({ preventScroll: true }); } catch (e) {}
      return;
    }
    const title = String((name && name.value) || '').trim().slice(0, 80) || '未命名模板';
    const item = {
      id: 'tpl-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      title: title,
      body: text.slice(0, 20000)
    };
    S.pendingTitle = title;
    S.pendingAction = 'add';
    S.saveToken = String(Date.now()) + Math.random().toString(36).slice(2, 6);
    S.savePending = true;
    if (hint) { hint.textContent = '保存中…'; hint.style.color = '#86868b'; }
    send({
      __dbTpl: 'save',
      token: S.saveToken,
      templates: [item].concat(S.templates.filter((t) => t && t.id !== item.id))
    });
    setTimeout(() => {
      if (!S.savePending) return;
      S.savePending = false;
      if (hint) { hint.textContent = '保存超时，请重试'; hint.style.color = '#c0392b'; }
    }, 8000);
  }

  function place() {
    const ed = getEditor();
    if (!ed || !ed.isConnected) {
      if (S.icon) S.icon.style.display = 'none';
      if (S.panel) S.panel.style.display = 'none';
      return;
    }
    const frame = frameOf(ed);
    const r = frame.getBoundingClientRect();
    if (!r.width || !r.height) {
      if (S.icon) S.icon.style.display = 'none';
      if (S.panel) S.panel.style.display = 'none';
      return;
    }
    if (S.icon) {
      let left = r.left - 30;
      if (left < 8) left = r.left + 8;
      const top = Math.max(8, Math.min(window.innerHeight - 32, r.bottom - 34));
      S.icon.style.left = Math.round(left) + 'px';
      S.icon.style.top = Math.round(top) + 'px';
    }
    if (S.panel && S.panelOpen) {
      const width = 300;
      let left = r.left;
      left = Math.max(8, Math.min(window.innerWidth - width - 8, left));
      const maxH = Math.max(120, Math.min(300, r.top - 16));
      S.panel.style.left = Math.round(left) + 'px';
      S.panel.style.bottom = Math.round(window.innerHeight - r.top + 8) + 'px';
      S.panel.style.maxHeight = Math.round(maxH) + 'px';
      const list = S.panel.querySelector('#__db_tpl_list');
      if (list) list.style.maxHeight = Math.max(56, Math.min(224, maxH - 44)) + 'px';
    }
  }

  function syncIcon() {
    const ed = getEditor();
    if (!S.enabled || !ed || !ed.isConnected || (!S.active && !S.panelOpen)) {
      if (S.icon) S.icon.style.display = 'none';
      return;
    }
    ensureIcon();
    S.icon.style.display = 'block';
    place();
  }

  function openPanel() {
    if (!S.enabled) return;
    ensurePanel();
    closeCtx();
    S.panelOpen = true;
    S.formOpen = false;
    S.savePending = false;
    S.pendingAction = '';
    S.query = '';
    const input = S.panel.querySelector('#__db_tpl_search');
    if (input) input.value = '';
    setFormOpen(false);
    renderList();
    S.panel.style.display = 'block';
    requestConfig(false);
    syncIcon();
    place();
    try { input.focus({ preventScroll: true }); } catch (e) {}
  }

  function closePanel() {
    closeCtx();
    S.panelOpen = false;
    S.formOpen = false;
    S.savePending = false;
    S.pendingAction = '';
    if (S.panel) {
      S.panel.style.display = 'none';
      const status = S.panel.querySelector('#__db_tpl_status');
      if (status) status.style.display = 'none';
    }
    syncIcon();
  }

  async function insertTemplate(text) {
    const ed = getEditor();
    if (!ed) return;
    const body = String(text == null ? '' : text);
    closePanel();
    // 必须在 focus() 前取：focus 会触发 focusin，里面的 saveSelection 会把光标重置到默认位置
    const saved = S.savedRange;
    try { ed.focus({ preventScroll: true }); } catch (e) {}
    let range = saved;
    try {
      if (!range || !ed.contains(range.commonAncestorContainer)) {
        range = document.createRange();
        range.selectNodeContents(ed);
        range.collapse(false);
      }
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    } catch (e) { return; }

    const before = String(ed.innerText || '');
    let done = false;
    // 先走浏览器原生 insertText：ProseMirror 会按当前 DOM 光标同步自己的 selection，
    // 对"插在鼠标位置"最准；换行由浏览器按段落处理。
    try { done = document.execCommand('insertText', false, body); } catch (e) {}
    if (!done || String(ed.innerText || '') === before) done = false;
    // 原生命令没生效时再用合成 paste（豆包自己的粘贴处理器也能处理换行）
    if (!done) {
      try {
        const dt = new DataTransfer();
        dt.setData('text/plain', body);
        const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
        ed.dispatchEvent(ev);
        await new Promise((r) => setTimeout(r, 30));
        done = String(ed.innerText || '') !== before;
      } catch (e) {}
    }
    if (!done) {
      // 最后兜底：直接往当前 range 塞文本节点 + <br>，再补一个 input 事件
      try {
        const sel = window.getSelection();
        const r = sel && sel.rangeCount ? sel.getRangeAt(0) : null;
        if (r) {
          r.deleteContents();
          const frag = document.createDocumentFragment();
          const lines = body.split('\n');
          lines.forEach((line, i) => {
            if (i) frag.appendChild(document.createElement('br'));
            frag.appendChild(document.createTextNode(line));
          });
          r.insertNode(frag);
          r.collapse(false);
          ed.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: body }));
        }
      } catch (e) {}
    }
    saveSelection();
    requestConfig(false);
  }

  document.addEventListener('focusin', (e) => {
    try {
      const ed = e.target && e.target.closest ? e.target.closest('[contenteditable="true"]') : null;
      if (ed) {
        S.editor = ed;
        S.active = true;
        saveSelection();
        requestConfig(false);
        syncIcon();
        return;
      }
    } catch (e) {}
    if (S.panel && S.panel.contains(e.target)) return;
    if (S.icon && e.target === S.icon) return;
    S.active = false;
    if (!S.panelOpen) syncIcon();
  }, true);

  document.addEventListener('focusout', (e) => {
    try {
      const ed = e.target && e.target.closest ? e.target.closest('[contenteditable="true"]') : null;
      if (!ed) return;
      const to = e.relatedTarget;
      if (S.panel && to && S.panel.contains(to)) return;
      if (S.icon && to === S.icon) return;
      S.active = false;
      if (!S.panelOpen) syncIcon();
    } catch (e) {}
  }, true);

  document.addEventListener('selectionchange', () => {
    if (S.active) saveSelection();
  });

  document.addEventListener('mousedown', (e) => {
    if (!S.panelOpen) return;
    if (S.panel && S.panel.contains(e.target)) return;
    if (S.icon && e.target === S.icon) return;
    if (ctxEl && ctxEl.contains(e.target)) return;
    closePanel();
  }, true);

  document.addEventListener('mousedown', (e) => {
    if (!ctxEl) return;
    if (ctxEl.contains(e.target)) return;
    closeCtx();
  }, true);

  document.addEventListener('keydown', (e) => {
    if (ctxEl && e.key === 'Escape') { e.preventDefault(); closeCtx(); }
  }, true);

  window.addEventListener('scroll', () => {
    if (ctxEl) closeCtx();
    if (S.enabled) place();
  }, { passive: true, capture: true });
  window.addEventListener('resize', () => {
    if (ctxEl) closeCtx();
    if (S.enabled) place();
  });

  window.addEventListener('message', (e) => {
    let d = e.data;
    if (typeof d === 'string') { try { d = JSON.parse(d); } catch (err) { return; } }
    if (!d) return;

    if (d.__dbTplSaved) {
      if (!S.savePending || d.token !== S.saveToken) return;
      S.savePending = false;
      const action = S.pendingAction;
      S.pendingAction = '';
      if (!d.ok) {
        if (action === 'delete') {
          showStatus(d.error ? ('删除失败: ' + d.error) : '删除失败，请重试', true);
        } else {
          const hint = S.panel && S.panel.querySelector('#__db_tpl_hint');
          if (hint) {
            hint.textContent = d.error ? ('保存失败: ' + d.error) : '保存失败，请重试';
            hint.style.color = '#c0392b';
          }
        }
        return;
      }
      if (Array.isArray(d.templates)) S.templates = d.templates;
      if (action === 'delete') {
        renderList();
        place();
        showStatus('已删除模板「' + S.pendingTitle + '」');
        return;
      }
      if (S.panel) {
        const input = S.panel.querySelector('#__db_tpl_search');
        if (input) input.value = '';
      }
      S.query = '';
      S.selected = 0;
      setFormOpen(false);
      renderList();
      place();
      showStatus('已保存模板「' + S.pendingTitle + '」');
      return;
    }

    if (!d.__dbTplConfig) return;
    S.reqPending = false;
    S.lastFetch = Date.now();
    S.enabled = d.enabled !== false;
    S.templates = Array.isArray(d.templates) ? d.templates : [];
    if (!S.enabled) { closePanel(); return; }
    if (S.panelOpen && !S.formOpen) renderList();
    syncIcon();
  });

  requestConfig(true);
})();
