// ============================================================
//  豆包多开管理器 v3.0 · 视图池架构
//  核心思路继承自 doubao-video-multi:
//    单窗口 + WebContentsView 常驻视图池, 切号=显隐切换(毫秒级,不丢状态)
//  在其基础上修复/增强:
//    1. userData 重定向到本目录(E盘), 不再写 C 盘 AppData
//    2. GPU 硬件加速默认开启(兼容模式可选), 不再全局禁用
//    3. 渲染进程崩溃自动重建视图; 加载失败自动重试并标记状态
//    4. 掉线检测改用强凭证 Cookie(不再用 DOM 文本正则, 避免误报)
//    5. 缩放快捷键真正作用于豆包页面(原版只作用于主窗口, 无效)
//    6. 新增下载处理: 生成的视频/图片自动保存并可一键打开
//    7. 权限请求白名单; 关窗最小化到托盘(可关); 单实例锁
//    8. 登录监控防重入、定时器必清; 昵称提取只在登录成功时执行一次
// ============================================================
const { app, BrowserWindow, WebContentsView, ipcMain, Menu, session, shell, Tray, nativeImage, dialog, screen, net, clipboard } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const dlName = require('./download-name');   // 纯函数: 下载自动命名, 不依赖 electron
const { reorderAccounts } = require('./account-order');   // 纯函数: 账号顺序重排(保证不丢)
const pageSearch = require('./page-search');   // 注入豆包页面的搜索脚本 + 结果整理
const searchCache = require('./search-cache');   // 纯函数: 聚合搜索本地缓存(档2), 不依赖 electron
const clipStore = require('./clip-store');   // 剪贴板临时图片: 批次目录命名 + 保留策略清理
const genState = require('./gen-state');   // 页面尾部文案判定: 后台任务/完成/失败(嵌进注入脚本)
const clipClipboard = require('./clip-clipboard');   // 文件+文字混合写剪贴板的 PowerShell 脚本
const reclaimPlan = require('./reclaim-plan');   // 自动内存回收：只挑长时间没用的账号
const refreshPlan = require('./refresh-plan');   // 定时刷新：只挑到期且没人用的账号
const templateStore = require('./template-store');   // 输入框模板库的数据清洗
const shareLink = require('./share-link');           // 分享链接校验（只允许豆包对话页）
const localUpdate = require('./local-update');       // 手动更新包：版本判定 + PowerShell 脚本

// v3.0.12: 打包成便携版后没有 bat 帮忙传参数, 而部分机器的 GPU 进程沙箱会被系统策略拦截
// (表现为连续报 GPU process isn't usable 然后白屏/闪退)。在这里兜底, 双击 exe 即可启动。
try {
  app.commandLine.appendSwitch('no-sandbox');
  app.commandLine.appendSwitch('disable-gpu-sandbox');
  app.commandLine.appendSwitch('disable-dev-shm-usage');
} catch (e) {}

// ---------- 路径与日志 ----------
const APP_DIR = __dirname;
// v3.0.12: 打包成便携版后, 代码在 resources/app 里, 数据若也写在那里会藏得很深;
// 所以打包态统一放到 exe 同级目录, 整个文件夹可以随便搬到别的电脑。
const DATA_DIR = app.isPackaged ? path.dirname(app.getPath('exe')) : APP_DIR;
const USER_DIR = path.join(DATA_DIR, 'userdata');
const DOWNLOAD_DIR = path.join(DATA_DIR, 'downloads');

// v4.2: 下载目录可在设置里改。默认用系统的"下载"文件夹。
// 本机目录可能不可写(被策略拦/被重定向到不存在的盘), 所以做三级回退:
//   1. 用户自定义路径 → 2. 系统下载文件夹 → 3. 桌面 → 4. 都不行则返回空串
// 返回空串时由调用方弹设置窗口让用户自己选, 不能静默失败。
function isDirWritable(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    // 光存在不够, 真写一个文件才能确认有写权限
    const probe = path.join(dir, '.write-probe-' + Date.now() + '.tmp');
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
    return true;
  } catch (e) {
    return false;
  }
}

function systemDownloadsDir() {
  try {
    const d = app.getPath('downloads');
    if (d) return d;
  } catch (e) { log('取系统下载文件夹失败: ' + e.message); }
  return '';
}

function getDownloadDir() {
  const custom = String(prefs.downloadDir || '').trim();
  if (custom) {
    if (isDirWritable(custom)) return custom;
    log('自定义下载目录不可用, 改用系统下载文件夹: ' + custom);
  }
  const dl = systemDownloadsDir();
  if (dl && isDirWritable(dl)) return dl;
  if (dl) log('系统下载文件夹不可写, 改用桌面: ' + dl);

  try {
    const desk = app.getPath('desktop');
    if (desk && isDirWritable(desk)) return desk;
    if (desk) log('桌面不可写: ' + desk);
  } catch (e) { log('取桌面路径失败: ' + e.message); }

  log('没有可用的下载目录, 需要用户手动设置');
  return '';
}

// 在资源管理器里打开当前下载目录(托盘菜单/侧栏链接/下载完成提示共用)
function openDownloadFolder() {
  const dir = getDownloadDir();
  if (!dir) {
    pushToRenderer('download:noDir');
    return;
  }
  try {
    shell.openExternal('file:///' + dir.replace(/\\/g, '/'));
  } catch (e) { log('打开下载目录失败: ' + e.message); }
}
const LOG_FILE = path.join(DATA_DIR, 'app-run.log');
app.setPath('userData', USER_DIR);
try { app.setPath('crashDumps', path.join(USER_DIR, 'crashes')); } catch (e) {}

function log(msg) {
  try { fs.appendFileSync(LOG_FILE, '[' + new Date().toISOString() + '] ' + msg + '\n'); } catch (e) {}
}
try {
  const st = fs.statSync(LOG_FILE);
  if (st.size > 1024 * 1024) fs.unlinkSync(LOG_FILE); // 超过 1MB 重新开始
} catch (e) {}
log('=== v3 启动 ===');

// ---------- 偏好设置(先于 ready 读取, 因为兼容模式要提前决定) ----------
// ---------- JSON 原子读写 ----------
// 原写法是 writeFileSync 直接覆盖、读失败就 return 空对象。
// accounts.json 一旦因断电或强杀进程写坏，下次启动读成空数组，
// 再添加一个账号就把空数组写回去 —— 原来的账号列表彻底没了，
// userdata 里那些登录态分区也变成认不出来的孤儿。
// 现在：写临时文件 -> 备份旧文件 -> rename 原子替换；
// 读失败优先用备份，备份也没有就返回 fallback 但**不动原文件**。
function atomicWriteJson(file, data, opts) {
  const o = opts || {};
  const tmp = file + '.tmp';
  const bak = file + '.bak';
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(data, null, o.compact ? 0 : 2), 'utf-8');
    // 缓存这种可再生的数据不拷贝 .bak，省一半 IO 和盘占用；账号/配置仍保留备份
    if (!o.noBak && fs.existsSync(file)) {
      try { fs.copyFileSync(file, bak); } catch (e) {}
    }
    fs.renameSync(tmp, file);
    return true;
  } catch (e) {
    log('写入失败 ' + path.basename(file) + ': ' + e.message);
    try { fs.rmSync(tmp, { force: true }); } catch (err) {}
    return false;
  }
}

function readJsonSafe(file, fallback, label) {
  const bak = file + '.bak';
  try {
    if (!fs.existsSync(file)) return fallback;
    const raw = fs.readFileSync(file, 'utf-8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch (e) {
    log('读取失败 ' + (label || path.basename(file)) + ': ' + e.message);
    // 留一份损坏现场的副本：恢复之后原文件会被正常数据覆盖，
    // 事后想知道"当时坏在哪"就靠这个 .corrupt 文件了。
    try { fs.copyFileSync(file, file + '.corrupt'); } catch (err0) {}
    try {
      if (fs.existsSync(bak)) {
        const fromBak = JSON.parse(fs.readFileSync(bak, 'utf-8'));
        log('已从备份恢复 ' + path.basename(bak));
        return fromBak;
      }
    } catch (err) {}
    log('[!] ' + path.basename(file) + ' 内容异常且无可用备份，本次用空值继续（原文件未改动）');
    return fallback;
  }
}

const PREFS_FILE = path.join(USER_DIR, 'prefs.json');
const TEMPLATES_FILE = path.join(USER_DIR, 'templates.json');

function loadTemplates() {
  return templateStore.sanitizeTemplates(readJsonSafe(TEMPLATES_FILE, [], 'templates'));
}

function saveTemplates(list) {
  const clean = templateStore.sanitizeTemplates(list);
  atomicWriteJson(TEMPLATES_FILE, clean);
  return clean;
}

function templatesPayload() {
  return {
    ok: true,
    enabled: prefs.templatesEnabled !== false,
    templates: loadTemplates()
  };
}

function broadcastTemplatesConfig() {
  for (const [, v] of viewPool) {
    try {
      if (v && v.webContents && !v.webContents.isDestroyed()) {
        v.webContents.send('templates:config-changed');
      }
    } catch (e) {}
  }
}

function loadPrefs() {
  const v = readJsonSafe(PREFS_FILE, {}, 'prefs');
  return (v && typeof v === 'object' && !Array.isArray(v)) ? v : {};
}
// compatGpu 默认 false（保留 GPU 加速）。
// 2026-10-28 排查结论：豆包的图片变成灰块，根因是「往页面插全屏合成层」——
// 早期版本把复选框插进图片容器、后来又把浮层做成 width/height:100%，都会触发。
// 改成 0×0 容器 + 子元素 fixed 定位后，GPU 开着也正常（实测 4/4 张 CDN 图全加载）。
// 这个开关留着是兜底：万一某些机器上仍有问题，手动设 true 即可退化成软件渲染。
let prefs = Object.assign({ closeToTray: true, winBounds: null, updateUrl: '', downloadDir: '', compatGpu: false, downloadRename: false, downloadRenameFormat: dlName.DEFAULT_FORMAT, downloadRenameCustom: dlName.DEFAULT_CUSTOM, templatesEnabled: true, sidebarWidth: 260, searchCache: false, recentSearches: [] }, loadPrefs());
if (!Array.isArray(prefs.recentSearches)) prefs.recentSearches = [];
function savePrefs() {
  atomicWriteJson(PREFS_FILE, prefs);
}

// 聚合搜索本地缓存（档2，默认关）。开关在 prefs.searchCache，数据单独存一个文件，
// 不跟 prefs.json 混在一起——缓存可能几百 KB，prefs 要保持小而稳。
const SEARCH_CACHE_FILE = path.join(USER_DIR, 'search-cache.json');
function loadSearchCache() {
  const store = searchCache.sanitizeStore(readJsonSafe(SEARCH_CACHE_FILE, searchCache.emptyStore(), 'search-cache'));
  // 老版本偶发「面板没刷新，把上一个词的结果写进这个桶」。这些条目对本词就是噪声，
  // 读盘时顺手丢掉；缓存只补字面含关键词的历史消息。
  try {
    const dropped = searchCache.dropNonLiteral(store);
    if (dropped) log('缓存清理: 丢弃 ' + dropped + ' 条不含关键词的旧条目');
  } catch (e) {}
  return store;
}
function saveSearchCache(store) {
  // 缓存可重建：不拷贝 .bak、用紧凑 JSON，并去掉冗余的 sig（读时现算）
  atomicWriteJson(SEARCH_CACHE_FILE, searchCache.serialize(store), { noBak: true, compact: true });
  // 兼容老版本：以前每次写都会留 .bak，这里顺手清掉，别让旧消息一直占着盘
  try { fs.rmSync(SEARCH_CACHE_FILE + '.bak', { force: true }); } catch (e) {}
}

if (prefs.compatGpu) {
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('disable-gpu');
  log('兼容模式: 已禁用 GPU');
}

// ---------- 全局常量 ----------
const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36';
const DOUBAO_URL = 'https://www.doubao.com/chat/';
// 侧栏宽度可拖动调整：prefs.sidebarWidth 记住上次的值，主进程拿它算豆包页面的 x / 宽度
const SIDEBAR_MIN = 168;
const SIDEBAR_MAX = 360;
let SIDEBAR_WIDTH = Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, Math.round(Number(prefs.sidebarWidth) || 260)));
const PALETTE = ['#4F86F7', '#00B578', '#FF7D00', '#E16531', '#7261A3', '#2BA6A0', '#D22E45', '#5B8C5A'];

// 登录凭证特征: 强凭证(登录后才会出现) 与 匿名/埋点 key
const AUTH_RE = /sessionid|session_tt|uid_tt|user_tt|user_ticket|login_uid|auth_token|user_token|passport_auth|sid_tt|sso_|store-region/i;
const ANON_RE = /ttwid|s_v_web_id|msToken|bd_ticket|__tea|tea_|flow_|logid|ab_|monitor|rum|perf|gid|vid|csrf|publish|i18next/i;

// ---------- 运行状态 ----------
let mainWindow = null;
let tray = null;
let activeAccountId = null;
const viewPool = new Map();          // accountId -> WebContentsView (常驻不销毁)
const badges = new Map();            // accountId -> 'online'|'pending'|'offline'|'loadfail'
const monitors = new Map();          // accountId -> {timer,diag,done}
const nameAttempts = new Map();      // accountId -> 昵称识别已尝试次数
const forceQuitting = { value: false };

// ---------- 账号持久化 ----------
const accountsFile = () => path.join(USER_DIR, 'accounts.json');
function loadAccounts() {
  const list = readJsonSafe(accountsFile(), [], 'accounts');
  return Array.isArray(list) ? list : [];
}
function saveAccounts(list) {
  atomicWriteJson(accountsFile(), Array.isArray(list) ? list : []);
}

// ---------- 视图几何 ----------
function getContentBounds() {
  if (!mainWindow || mainWindow.isDestroyed()) return { x: SIDEBAR_WIDTH, y: 0, width: 900, height: 600 };
  const b = mainWindow.getContentBounds();
  return {
    x: SIDEBAR_WIDTH,
    y: 0,
    width: Math.max(400, b.width - SIDEBAR_WIDTH),
    height: Math.max(300, b.height)
  };
}

// 统一的视图挂载/卸载。原来 addChildView + setBounds + setVisible 这三行
// 散落在 5 个地方，漏写其中任何一行都会让视图隐形或者盖住界面
// （2026-10-30 踩过：群发后切账号一片空白，就是少了一句 setVisible）。
// 以后要挂视图，只调 attachView。
function attachView(view) {
  if (!view || !mainWindow || mainWindow.isDestroyed()) return;
  try { mainWindow.contentView.addChildView(view); } catch (e) {}
  try { view.setBounds(getContentBounds()); } catch (e) {}
  try { view.setVisible(!isUiModalOpen()); } catch (e) {}
}

function detachView(view) {
  if (!view || !mainWindow || mainWindow.isDestroyed()) return;
  try { mainWindow.contentView.removeChildView(view); } catch (e) {}
}

// v4.1: 弹窗(检查更新/关于等)是主窗口 DOM 层, 而账号页面是 WebContentsView 原生层。
// 原生视图永远绘制在 DOM 之上, 且它从侧栏右侧铺满整个内容区 —— 只要登录了账号,
// 居中的 380px 弹窗就整块被豆包页面盖住, 用户看到的就是"点了检查更新没反应"。
// 所以弹窗打开期间把激活视图隐藏, 关闭时再显示回来。
// 原来是一个布尔 uiModalOpen：同时开两个弹窗时，关掉其中一个就会把视图恢复出来，
// 另一个弹窗又被原生视图盖住（"点了没反应"）。改成集合，只有全关完才恢复视图。
const uiModalStack = new Set();
function isUiModalOpen() { return uiModalStack.size > 0; }
function setUiModal(id, open) {
  const key = String(id || 'default');
  if (open) uiModalStack.add(key); else uiModalStack.delete(key);
  applyViewVisibility();
}

function applyViewVisibility() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const v = getActiveView();
  if (!v) return;
  log('弹窗' + (isUiModalOpen() ? '打开(' + uiModalStack.size + '个): 隐藏账号视图' : '全部关闭: 恢复账号视图'));
  try {
    v.setVisible(!isUiModalOpen());
    // 焦点原来在账号视图里, 视图藏起来后键盘事件就没人接了(Esc/Enter 全失效),
    // 所以弹窗期间把焦点交回主窗口
    if (isUiModalOpen() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.focus();
    }
    return;
  } catch (e) {}
  // 兜底: 运行时不支持 View.setVisible 时, 用挂载/卸载代替
  try {
    if (isUiModalOpen()) {
      mainWindow.contentView.removeChildView(v);
    } else {
      mainWindow.contentView.addChildView(v);
      v.setBounds(getContentBounds());
    }
  } catch (e) { log('切换视图可见性失败: ' + e.message); }
}

// 下载改名要标出是哪个账号下的。后台账号也可能触发下载, 所以先按
// WebContents 反查 viewPool; blob 下载拿不到 WebContents 时退回当前账号。
function accountLabelForDownload(item) {
  let wc = null;
  try { wc = item.getWebContents && item.getWebContents(); } catch (e) {}
  let id = null;
  if (wc) {
    try {
      for (const [k, v] of viewPool) {
        if (v && v.webContents && v.webContents === wc) { id = k; break; }
      }
    } catch (e) {}
  }
  if (!id) id = activeAccountId;
  if (!id) return '未分配账号';
  try {
    const a = loadAccounts().find(x => x.id === id);
    if (a && a.label) return a.label;
  } catch (e) {}
  return String(id);
}

// ---------- 会话级钩子(下载/权限), 每个分区只挂一次 ----------
function ensureSessionHooks(accountId) {
  const key = 'persist:' + accountId;
  let ses;
  try { ses = session.fromPartition(key); } catch (e) { return; }
  if (!ses || ses.__hooksDone) return;
  ses.__hooksDone = true;

  // 记录本分区内出现过的"用户信息类"接口(含 Worker 发起的请求), 供昵称识别重放
  ses.__apiLog = [];
  try {
    ses.webRequest.onCompleted({ urls: ['*://*.doubao.com/*'] }, (details) => {
      try {
        if (details.method !== 'GET') return;
        const low = details.url.toLowerCase();
        const interesting = low.indexOf('/user') >= 0 || low.indexOf('userinfo') >= 0 ||
          low.indexOf('user_info') >= 0 || low.indexOf('/account') >= 0 ||
          low.indexOf('passport') >= 0 && low.indexOf('info') >= 0;
        const junk = ['beat', 'heartbeat', 'track', 'monitor', 'report', '/log'].some(j => low.indexOf(j) >= 0);
        if (interesting && !junk && ses.__apiLog.length < 60) {
          if (ses.__apiLog.indexOf(details.url) < 0) ses.__apiLog.push(details.url);
        }
      } catch (e) {}
    });
  } catch (e) { log('webRequest 钩子失败: ' + e.message); }

  // 下载: 统一存到设置里的下载目录(默认 程序目录\downloads), 不按账号分子目录
  // v4.2.5: 设置里打开「下载改名」时, 按选中的格式模板重命名（默认 账号_日期_原文件名）。
  // 开关关闭时 name === original, 下面这段跟原来的行为逐字等价(原名 + 同名 (1)(2)),
  // 不多做一个动作, 也不会写任何额外文件。
  ses.on('will-download', (event, item) => {
    // 一个可用的目录都没有: 取消这次下载, 弹设置窗口让用户自己选
    const dir = getDownloadDir();
    if (!dir) {
      try { event.preventDefault(); } catch (e) {}
      log('没有可用下载目录, 已取消下载并提示用户设置');
      pushToRenderer('download:noDir');
      return;
    }
    const original = item.getFilename() || ('file-' + Date.now());
    let name = original;
    if (prefs.downloadRename === true) {
      try { name = dlName.formatFileName(original, accountLabelForDownload(item), null, prefs.downloadRenameFormat, prefs.downloadRenameCustom); }
      catch (e) { log('下载命名失败, 保留原名: ' + e.message); name = original; }
    }
    try {
      let savePath = path.join(dir, name);
      let i = 1;
      const ext = path.extname(name), stem = path.basename(name, ext);
      while (fs.existsSync(savePath) && i < 10000) {
        savePath = path.join(dir, stem + '(' + i + ')' + ext); i++;
      }
      item.setSavePath(savePath);
      log('下载开始: ' + original + (name !== original ? '  -> ' + name : ''));
    } catch (e) { log('下载设置失败: ' + e.message); }
    item.once('done', (e2, state) => {
      if (state === 'completed') {
        log('下载完成: ' + item.getSavePath());
        // 页面右下角的 toast 已经够了(6 秒自动消失, 还带"打开目录"),
        // 不再弹 Windows 托盘气泡 —— 那个会带叮咚声, 太吵。
        pushToRenderer('download:done', { file: path.basename(item.getSavePath()), dir: path.dirname(item.getSavePath()) });
      } else if (state === 'interrupted') {
        log('下载中断: ' + item.getFilename());
      }
    });
  });

  // 权限白名单: 常用放行, 其余拒绝(避免页面权限弹窗卡死)
  ses.setPermissionRequestHandler((wc, permission, callback) => {
    const allow = ['media', 'clipboard-sanitized-write', 'notification', 'fullscreen', 'pointerLock', 'clipboard-read'];
    callback(allow.indexOf(permission) >= 0);
  });
}

// ---------- 页面内脚本 ----------
const WEBDRIVER_PATCH = "Object.defineProperty(navigator,'webdriver',{get:()=>undefined});";

// 昵称识别: 重放主进程记录到的用户信息接口(cands 由外部传入) + DOM 兜底策略
const DETECT_NAME_SCRIPT = `(async (cands) => {
  try {
  const clean = (s)=>String(s||'').replace(/\\s+/g,' ').trim();
  const bodyTxt = (document.body && document.body.innerText) || '';
  if (/扫码登录|手机号登录|验证码登录|^登录$/.test(bodyTxt)) return {name:'',source:'login-page'};
  const BAD = /(登录|退出|注册|下载|更多|最近|对话|工作|关于|设置|帮助|反馈|搜索|首页|返回|收起|展开|取消|确定|删除|重命名|新建|热门|推荐|免费|会员|升级|签到|消息|通知|历史|收藏|资料|我的|编辑|分享|复制|清空|全部|加载|暂无|PPT|图像|视频|研究|播客|录音|转写|文档|表格|代码|翻译|创作|技能|云盘|项目|置顶|深度思考|联网|豆包|助手|模型|默认)/i;
  const JUNK = /^(success|succeeded|failed|failure|fail|ok|okay|true|false|null|none|unknown|yes|no|0|1)$/i;
  const isName = (t)=>{
    t = clean(t);
    if (!t || t.length<1 || t.length>15) return false;
    if (BAD.test(t)) return false;
    if (JUNK.test(t)) return false;
    if (/^[0-9.-]+$/.test(t)) return false;
    return true;
  };

  // ---- 策略0(最可靠): 重放用户信息接口并深挖昵称字段 ----
  const NAME_KEY_RE = /^(nick|nickname|user_?name|display_?name|screen_?name|platform_screen_?name)$/i;
  function digName(obj, depth){
    if (!obj || typeof obj !== 'object' || depth > 6) return null;
    let generic = null;
    for (const k of Object.keys(obj)){
      let v;
      try { v = obj[k]; } catch(e){ continue; }
      if (v == null) continue;
      if (typeof v === 'string'){
        if (NAME_KEY_RE.test(k) && isName(v)) return clean(v);
        if (!generic && /^name$/i.test(k) && isName(v)) generic = clean(v);
      } else if (typeof v === 'object'){
        const r = digName(v, depth+1);
        if (r) return r;
      }
    }
    return generic;
  }
  async function tryUrl(u){
    try {
      const r = await fetch(u, { credentials:'include', headers:{'accept':'application/json'} });
      if (!r.ok) return null;
      const ct = r.headers.get('content-type') || '';
      if (ct.indexOf('json') < 0) return null;
      const j = await r.json();
      const root = (j && typeof j === 'object') ? (j.data || j.result || j.user || j) : null;
      const n = digName(root, 0);
      if (n) return { name:n, source:'api-replay:' + u.slice(0,90) };
    } catch(e){}
    return null;
  }
  // ---- 策略0a(首选): 豆包已知的用户信息接口, 直接带凭证重放 ----
  try {
    const known = [
      'https://www.doubao.com/passport/account/info/v2/?language=zh_cn',
      'https://www.doubao.com/passport/account/info/v2/'
    ];
    for (const u of known){
      const hit = await tryUrl(u);
      if (hit) return hit;
    }
  } catch(e){}

  // ---- 策略0b: 主进程记录到的其他候选接口 ----
  try {
    // 候选列表来自主进程 webRequest 记录(能覆盖 Web Worker 内的请求)
    const urls = Array.isArray(cands) ? cands : [];
    const seen = new Set();
    for (const u of urls){
      if (seen.has(u)) continue;
      seen.add(u);
      const hit = await tryUrl(u);
      if (hit) return hit;
    }
  } catch(e){}

  // ---- 策略1: 退出登录容器 ----
  let logoutEl = null;
  [...document.querySelectorAll('*')].forEach(el=>{
    if (el.children.length===0 && /^退出登录$/.test(clean(el.textContent))) logoutEl = el;
  });
  if (logoutEl) {
    let c = logoutEl;
    for (let i=0;i<4 && c.parentElement;i++) c = c.parentElement;
    const found = [];
    c.querySelectorAll('*').forEach(el=>{
      if (el.children.length>0) return;
      const t = clean(el.textContent || el.getAttribute('alt') || '');
      if (isName(t) && !/^退出登录$|^设置$|^更多$/.test(t)) found.push(t);
    });
    if (found.length) return {name:found[0], source:'logout-container'};
  }
  // ---- 策略2: localStorage 用户信息字段 ----
  try {
    for (let i=0;i<localStorage.length;i++){
      const k = localStorage.key(i);
      if (!/user|account|profile|passport/i.test(k)) continue;
      const v = localStorage.getItem(k);
      if (!v || v.length>8000) continue;
      try {
        const obj = JSON.parse(v);
        const cand = obj && (obj.nick || obj.nickname || obj.name || obj.user_name || obj.userName || (obj.data && (obj.data.nick||obj.data.name)));
        if (typeof cand === 'string' && isName(cand)) return {name:cand.trim(), source:'localStorage:'+k};
      } catch(e2) {}
    }
  } catch(e) {}
  // ---- 策略3: 左下角头像 alt ----
  const w = window.innerWidth, h = window.innerHeight;
  const imgs = [...document.querySelectorAll('img')]
    .map(i=>({el:i, r:i.getBoundingClientRect()}))
    .filter(a=>a.r.width>20 && a.r.left<w*0.5 && a.r.top>h*0.5);
  for (const a of imgs){
    const t = clean(a.el.alt || a.el.getAttribute('aria-label') || '');
    if (isName(t)) return {name:t, source:'avatar-alt'};
  }
  return {name:'', source:'none'};
  } catch(err){
    return {name:'', source:'exception:' + ((err && err.message) || String(err)).slice(0,120)};
  }
})`;

// 对默认名("账号 N")的账号尝试自动识别昵称并改名; force=true 时无视默认名限制
async function tryAutoRename(accountId, force) {
  const list = loadAccounts();
  const acc = list.find(a => a.id === accountId);
  if (!acc || acc.pending) return;
  if (!force && !/^账号\s*\d+$/.test(acc.label)) return;  const v = viewPool.get(accountId);
  if (!v || v.webContents.isDestroyed()) return;
  await new Promise(r => setTimeout(r, 3000));
  try {
    if (!v || v.webContents.isDestroyed()) return;
    // 候选: 主进程 webRequest 记录到的用户信息类接口(含 Worker 请求)
    let cands = [];
    try {
      const ses = session.fromPartition('persist:' + accountId);
      if (ses && Array.isArray(ses.__apiLog)) cands = ses.__apiLog.slice();
    } catch (e) {}
    const script = '(' + DETECT_NAME_SCRIPT + ')(' + JSON.stringify(cands) + ');';
    const res = await v.webContents.executeJavaScript(script, true).catch((err) => {
      return { __rejected: true, msg: ((err && err.message) || String(err)).slice(0, 200), stack: ((err && err.stack) || '').slice(0, 400) };
    });
    if (res && res.__rejected) {
      log('识别脚本REJECT: ' + res.msg + ' | stack: ' + res.stack);
      return;
    }
    const name = res && res.name ? String(res.name).trim() : '';
    if (!name) {
      const n = (nameAttempts.get(accountId) || 0) + 1;
      nameAttempts.set(accountId, n);
      log('昵称识别为空: ' + accountId + ' source=' + (res && res.source) + ' | 候选数=' + cands.length +
        (cands.length ? ' | 首个=' + String(cands[0]).slice(0, 90) : '') +
        ' | 尝试次数=' + n);
      // 未成功则安排重试(接口数据稍后才完整), 最多 20 次 × 10 秒
      if (n < 20 && !force) {
        setTimeout(() => { tryAutoRename(accountId, false); }, 10000);
      }
      // 首次失败时打印候选数(重试由上方定时器负责)
      if (n === 1 && cands.length === 0) {
        log('提示: ' + accountId + ' 暂无候选接口, 页面可能尚未发起用户信息请求');
      }
      return;
    }
    nameAttempts.delete(accountId);
    const list2 = loadAccounts();
    const acc2 = list2.find(a => a.id === accountId);
    if (!acc2 || acc2.label === name) return;
    const wasDefault = /^账号\s*\d+$/.test(acc2.label);
    acc2.label = name;
    saveAccounts(list2);
    log('昵称识别成功: ' + name + ' (' + accountId + ') source=' + res.source + (wasDefault ? ' [自动]' : ' [手动触发]'));
    pushToRenderer('account:ready', { id: accountId, label: name });
  } catch (e) { log('昵称识别异常: ' + e.message); }
}

// ---------- 视图池 ----------
// 账号最近一次被切到的时间 / 最近一次清 session 缓存的时间。
// 自动回收只碰“长时间没用”的账号，避免把常用页面的缓存反复清冷（切号卡顿的来源之一）。
const accountLastActive = new Map();
const accountLastReclaim = new Map();
// 定时刷新页面：登录久了豆包会话会“降智”，每 4 小时 reload 一次空闲账号页面。
// dueAt 是下一次允许刷新的时间；reloadAccountPage/recreateView 会重新计时。
const pageRefreshDue = new Map();
const PAGE_REFRESH_INTERVAL_MS = 4 * 60 * 60 * 1000;
const PAGE_REFRESH_MIN_IDLE_MS = 2 * 60 * 1000;

function schedulePageRefresh(id) {
  if (!id) return;
  pageRefreshDue.set(id, Date.now() + PAGE_REFRESH_INTERVAL_MS);
}

function markBadge(id, st) {
  badges.set(id, st);
  pushToRenderer('badge:update', { id, status: st });
}

function createViewForAccount(account) {
  ensureSessionHooks(account.id);
  const view = new WebContentsView({
    webPreferences: {
      partition: 'persist:' + account.id,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      // v3.0.5: 采集套餐/会员信息(在主世界钩订阅接口), 见 member-preload.js
      preload: path.join(APP_DIR, 'member-preload.js'),
      // 便携版里 __dirname 是 resources/app, 而数据目录在 exe 同级;
      // 把真实数据目录传给 preload, 免得它把诊断日志写进 resources/app/userdata。
      additionalArguments: ['--dlm-data-dir=' + USER_DIR],
      // v3.0.3: 后台账号的页面也要保持正常节奏, 否则流式回复渲染被节流,
      // 完成信号会拖到很晚才出现(跨账号完成提醒会失效)
      backgroundThrottling: false
    }
  });
  view.__retries = 0;
  view.__createdAt = Date.now();   // v3.0.3: 用于过滤加载期的状态跳变
  accountLastActive.set(account.id, Date.now());
  schedulePageRefresh(account.id);
  const wc = view.webContents;

  wc.setUserAgent(CHROME_UA);

  // webdriver 补丁在 dom-ready 打(比 did-start-loading 更稳)
  wc.on('dom-ready', () => {
    wc.executeJavaScript(WEBDRIVER_PATCH, true).catch(() => {});
  });

  // v3.0.4: 回车发送的瞬间就把该账号标成"生成中"(侧栏立刻转圈),
  // 不用等豆包渲染出停止按钮(实测 1.1s), 也不用等下一轮轮询。
  wc.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && input.key === 'Enter' && !input.shift) {
      optimisticBusy(account.id);
    }
  });
  installAppShortcuts(wc);

  // v4.1: 焦点在账号页面里时, 应用菜单的加速键(Chromium 不转发给视图)按了没反应,
  // 这里把几个和账号无关的全局快捷键自己转一遍, 行为与菜单保持一致
  wc.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown' || input.alt || input.meta) return;
    const k = String(input.key || '').toLowerCase();
    if (input.control && !input.shift && k === 'u') {
      e.preventDefault();
      pushToRenderer('menu:checkUpdate');
    }
  });

  // 崩溃自愈: 渲染进程崩溃后自动重建同分区视图
  wc.on('render-process-gone', (e, detail) => {
    log('渲染进程退出: ' + account.id + ' reason=' + detail.reason);
    setTimeout(() => recreateView(account.id), 800);
  });

  // 加载失败: 自动重试 3 次, 之后标记 loadfail 由用户点击重试
  wc.on('did-fail-load', (e, code, desc, url, isMain) => {
    if (!isMain || code === -3) return; // -3=ABORTED(跳转被打断,忽略)
    log('加载失败: ' + account.id + ' code=' + code + ' url=' + url);
    if (view.__retries < 3) {
      view.__retries++;
      setTimeout(() => {
        try { if (!wc.isDestroyed()) wc.loadURL(DOUBAO_URL); } catch (err) {}
      }, 1200 * view.__retries);
    } else {
      markBadge(account.id, 'loadfail');
    }
  });
  wc.on('did-finish-load', () => {
    view.__retries = 0;
    const acc = loadAccounts().find(a => a.id === account.id);
    if (acc && acc.pending) markBadge(account.id, 'pending');
    else if (badges.get(account.id) !== 'offline') markBadge(account.id, 'online');
    // 已登录但仍是默认名的账号: 页面每次加载完自动尝试识别昵称
    if (acc && !acc.pending) setTimeout(() => tryAutoRename(account.id, false), 1000);
    // v3.0.6: 套餐信息改成短间隔轮询(拿到就停), 不再固定等 3 秒 / 9 秒
    // v3.0.7: 窗口放到 25 秒 —— 实测豆包订阅接口最晚到启动后 17 秒才返回
    waitMemberInfo(account.id, 25000);
  });

  // 弹窗一律交给系统浏览器
  wc.setWindowOpenHandler(({ url }) => {
    log('拦截新窗口: ' + url);
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  wc.loadURL(DOUBAO_URL).then(() => {
    log('视图加载完成: ' + account.label);
  }).catch((e) => log('视图加载失败: ' + account.label + ' ' + e.message));
  return view;
}

// 崩溃/异常后的重建: 保持分区不变, 若是当前激活视图则重新挂载
function recreateView(accountId, notify) {
  const acc = loadAccounts().find(a => a.id === accountId);
  if (!acc) return;
  const old = viewPool.get(accountId);
  const wasActive = (activeAccountId === accountId);
  if (old) {
    try { mainWindow.contentView.removeChildView(old); } catch (e) {}
    try { if (!old.webContents.isDestroyed()) old.webContents.close(); } catch (e) {}
    viewPool.delete(accountId);
  }
  const nv = createViewForAccount(acc);
  viewPool.set(accountId, nv);
  if (wasActive) attachView(nv);
  if (notify) {
    // 等新视图加载完再提示，不然「刷新成功」和实际白屏对不上
    try {
      nv.webContents.once('did-finish-load', () => notifyToast('已刷新账号：' + acc.label));
    } catch (e) {}
  }
  log('视图已重建: ' + accountId);
}

// ---------- 切号核心 ----------
function setActiveAccount(id) {
  const account = loadAccounts().find(a => a.id === id);
  if (!account) return false;

  if (activeAccountId && viewPool.has(activeAccountId)) {
    try { mainWindow.contentView.removeChildView(viewPool.get(activeAccountId)); } catch (e) {}
  }
  if (!viewPool.has(id)) {
    viewPool.set(id, createViewForAccount(account));
    log('视图池新建: ' + account.label);
  }
  const view = viewPool.get(id);
  // 长时间没用的页面先踢一脚：让隐藏的 renderer 先做一次布局/唤醒，
  // 再挂到窗口上，减少切过去第一下点击被长布局卡住。
  const idleMs = Date.now() - (accountLastActive.get(id) || 0);
  if (idleMs > 10 * 60 * 1000) {
    try { view.webContents.invalidate(); } catch (e) {}
    try {
      view.webContents.executeJavaScript('void (document.body && document.body.offsetHeight)', true).catch(() => {});
    } catch (e) {}
    log('唤醒空闲页面(' + Math.round(idleMs / 60000) + ' 分钟): ' + account.label);
  }
  attachView(view);
  accountLastActive.set(id, Date.now());
  activeAccountId = id;
  // 弹窗正处于打开状态时切号(如 Ctrl+1), 新挂上来的视图同样会盖住弹窗
  if (isUiModalOpen()) applyViewVisibility();
  prefs.lastActiveId = id;
  savePrefs();
  // 通知渲染进程同步侧栏高亮：托盘切号、Ctrl+数字、搜索跳转都走这里
  pushToRenderer('active:changed', { id: id });
  log('切换账号: ' + account.label + ' (池=' + viewPool.size + ')');

  // 兜底: 已登录但仍是默认名的账号, 切过去后给一次识别机会
  if (!account.pending && /^账号\s*\d+$/.test(account.label)) {
    setTimeout(() => tryAutoRename(id, false), 4000);
  }
  // v3.0.2: 切到该账号后自动核一次在线状态。
  // 用户往往是在这个页面上扫码登录的, 而添加时的登录监控可能早就超时结束了。
  setTimeout(() => autoCheckAccount(id), 2500);
  // v3.0.3: 切过来即视为已查看, 清掉"后台回复完成"标记并停止闪任务栏
  if (genDone.delete(id)) {
    pushToRenderer('badge:update', { id, status: badges.get(id) || 'online' });
  }
  try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.flashFrame(false); } catch (e) {}
  // v3.0.4: 切号瞬间立刻核一遍生成状态, 避免"刚发完消息就切走"的账号转圈迟到
  tickGenWatcher();
  return true;
}

function getActiveView() {
  if (!activeAccountId) return null;
  const v = viewPool.get(activeAccountId);
  return (v && !v.webContents.isDestroyed()) ? v : null;
}

// ---------- 登录监控 ----------
function clearMonitor(id) {
  const m = monitors.get(id);
  if (m) {
    if (m.timer) clearInterval(m.timer);
    if (m.diag) clearInterval(m.diag);
    monitors.delete(id);
  }
}

// ===== 账号在线状态检测(v3.0.2) =====
// 只在真实登录后才会出现的强凭证 cookie; 匿名/埋点类(ttwid/msToken/s_v_web_id 等)一律不算
const STRONG_AUTH_COOKIES = [
  'sessionid', 'sessionid_ss', 'sid_tt', 'uid_tt', 'uid_tt_ss',
  'sid_guard', 'multi_sids', 'sid_ucp_v1', 'ssid_ucp_v1',
  'passport_auth_status', 'passport_auth_status_ss'
];

function isStrongAuthCookie(name) {
  if (!name) return false;
  const n = String(name).toLowerCase();
  if (STRONG_AUTH_COOKIES.indexOf(n) >= 0) return true;
  if (ANON_RE.test(n)) return false;   // 埋点/匿名类先排除
  return AUTH_RE.test(n);
}

// 取该分区里所有豆包域 cookie。
// 实测(Electron 43): cookies.get({domain:'.doubao.com'}) 本身是能匹配的(24 条),
// 但会漏掉 www.doubao.com / accounts.doubao.com 等子域下的条目(全量 29 条)。
// 所以这里全量取一次再本地过滤, 覆盖更全, 也不依赖 Electron 的 domain 匹配语义。
async function getDoubaoCookies(accountId) {
  const ses = session.fromPartition('persist:' + accountId);
  const all = await ses.cookies.get({});
  return all.filter(c => {
    const d = String(c.domain || '').replace(/^\./, '').toLowerCase();
    return d === 'doubao.com' || d.endsWith('.doubao.com');
  });
}

// 检测单个账号。
// v3.0.13: 实测推翻"有强凭证 cookie = 已登录"这个前提 ——
// 未登录访客只要在页面上做过操作(例如发消息触发图形验证码), 豆包就会下发一整套
// sessionid / sid_tt / uid_tt / sid_guard(实测该访客分区有 21 个 cookie, 其中 8 个"强凭证")。
// 所以改成以 passport 接口为准:
//   真登录 -> { name:"示例昵称", user_id:7xxxxxxxxxx }
//   访客   -> { name:"account_info_error", user_id:0 }
async function detectAccountStatus(accountId, opts) {
  const o = opts || {};
  const res = { id: accountId, online: false, strong: [], cookieCount: 0, api: 'skip', verified: false };
  let cookies = [];
  try {
    cookies = await getDoubaoCookies(accountId);
  } catch (e) {
    res.error = e.message;
    return res;
  }
  res.cookieCount = cookies.length;
  res.strong = cookies.map(c => c.name).filter(isStrongAuthCookie);

  // 连凭证 cookie 都没有, 一定没登录, 不必请求接口
  if (!res.strong.length) { res.online = false; res.verified = true; return res; }

  // 只做"有没有凭证"的粗筛(登录监控用), 不下最终结论
  if (o.probe === false) { res.online = true; res.uncertain = true; return res; }

  try {
    const ses = session.fromPartition('persist:' + accountId);
    const r = await ses.fetch('https://www.doubao.com/passport/account/info/v2/?language=zh_cn', {
      method: 'GET',
      headers: { accept: 'application/json' },
      credentials: 'include',
      // 网络卡住时不能让检测永远挂着，卡住 15 秒就按"不确定"处理
      signal: AbortSignal.timeout(15000)
    });
    res.api = r.ok ? 'ok' : ('http-' + r.status);
    if (r.ok) {
      const j = await r.json().catch(() => null);
      const d = (j && j.data) || {};
      const name = String(d.name || '');
      const uid = Number(d.user_id || 0);
      const real = uid > 0 && !!name && name !== 'account_info_error' && d.is_visitor_account !== true;
      res.online = real;
      res.verified = true;
      res.nickname = real ? name : '';
      if (!real) res.guest = true;   // 明确的访客态(从未登录过)
    }
  } catch (e) {
    res.api = 'error';
  }
  // 接口没给出结论(网络异常等): 标记不确定, 由上层保持原状态, 避免网络抖动误判
  if (!res.verified) { res.uncertain = true; res.online = false; }
  return res;
}

// 把检测结果落到 accounts.json 与侧栏徽标。保活与手动检测共用同一出口。
function applyDetectResult(accountId, r) {
  const list = loadAccounts();
  const acc = list.find(a => a.id === accountId);
  if (!acc) return null;

  const curBadge = badges.get(accountId);
  // 页面自己都加载失败时, 状态判断没有意义, 不覆盖 loadfail
  if (curBadge === 'loadfail') {
    return { id: accountId, label: acc.label, online: r.online, skipped: 'loadfail', strong: r.strong.length };
  }

  // 接口没给出结论(网络异常): 保持现状, 别因为一次抖动把在线账号标成掉线
  if (r.uncertain) {
    return {
      id: accountId, label: acc.label,
      online: curBadge === 'online',
      uncertain: true, strong: r.strong.length, api: r.api
    };
  }

  const wasPending = !!acc.pending;

  if (r.online) {
    if (acc.pending) { acc.pending = false; saveAccounts(list); }
    if (curBadge !== 'online') markBadge(accountId, 'online');
    if (wasPending) {
      log('检测到已登录, 自动转正: ' + acc.label + ' | 凭证=' + r.strong.slice(0, 4).join(',') +
        ' | cookie=' + r.cookieCount + ' | api=' + r.api + (r.nickname ? ' | 昵称=' + r.nickname : ''));
      pushToRenderer('account:ready', { id: accountId, label: acc.label });
      // 转正后自动识别昵称(走统一的多策略识别)
      setTimeout(() => tryAutoRename(accountId, false), 1200);
    }
  } else if (r.guest) {
    // v3.0.13: 接口明确判定为访客态(有 cookie 但没登录)。
    // 归为"待登录"而不是"掉线" —— 访客 cookie 不代表曾经登录过。
    if (!acc.pending) { acc.pending = true; saveAccounts(list); }
    if (curBadge !== 'pending') {
      markBadge(accountId, 'pending');
      log('接口判定为未登录(访客态), 归为待登录: ' + acc.label + ' | cookie=' + r.cookieCount);
    }
  } else if (!acc.pending) {
    if (curBadge !== 'offline') {
      markBadge(accountId, 'offline');
      log('检测到掉线(强凭证消失): ' + acc.label + ' | cookie=' + r.cookieCount);
      pushToRenderer('account:logout', { id: accountId, label: acc.label });
    }
  } else if (curBadge !== 'pending') {
    // 从未登录过的新账号: 维持待登录
    markBadge(accountId, 'pending');
  }

  return { id: accountId, label: acc.label, online: r.online, wasPending, strong: r.strong.length, api: r.api };
}

async function autoCheckAccount(accountId) {
  try {
    const r = await detectAccountStatus(accountId);
    applyDetectResult(accountId, r);
  } catch (e) { log('自动检测异常: ' + e.message); }
}

function startLoginMonitor(accountId) {
  if (monitors.has(accountId)) return; // 防重入
  const m = { timer: null, diag: null, done: false };
  monitors.set(accountId, m);

  const getViewWC = () => {
    const v = viewPool.get(accountId);
    return (v && !v.webContents.isDestroyed()) ? v.webContents : null;
  };

  const finish = async (how) => {
    if (m.done) return;
    m.done = true;
    clearMonitor(accountId);
    const list = loadAccounts();
    const acc = list.find(a => a.id === accountId);
    if (!acc) return;

    if (how === 'success') {
      acc.pending = false;
      acc.addedAt = Date.now();
      saveAccounts(list);
      markBadge(accountId, 'online');
      pushToRenderer('account:ready', { id: accountId, label: acc.label });
      // 登录成功后自动识别昵称(走统一的多策略识别)
      setTimeout(() => tryAutoRename(accountId, false), 2000);
    } else {
      markBadge(accountId, 'pending');
      pushToRenderer('account:login-timeout', { id: accountId });
    }
  };

  const pollAll = async () => {
    if (m.done) return;
    // 第一步: 只看有没有凭证 cookie(便宜、不产生请求)
    const quick = await detectAccountStatus(accountId, { probe: false });
    if (!quick.online) return;            // 连 cookie 都没有, 继续等扫码

    // 第二步: 访客也会下发同一套 cookie, 必须让接口确认真的是登录了
    // (访客接口返回 { name:"account_info_error", user_id:0 })
    if (Date.now() - (m.lastProbe || 0) < 10000) return;  // 访客态每 10 秒才复核一次, 别把接口打爆
    m.lastProbe = Date.now();

    const v = await detectAccountStatus(accountId, { probe: true });
    if (v.verified && v.online) {
      log('登录成功(接口确认): ' + accountId + (v.nickname ? ' 昵称=' + v.nickname : ''));
      finish('success');
    } else if (v.verified) {
      log('cookie 已出现但接口判为访客态, 继续等待扫码: ' + accountId);
    } else {
      log('接口暂不可用, 稍后重试: ' + accountId + ' api=' + v.api);
    }
  };

  const wc = getViewWC();
  if (wc) {
    wc.on('did-navigate', pollAll);
    wc.on('did-navigate-in-page', pollAll);
    wc.once('did-finish-load', () => {
      setTimeout(() => {
        if (!m.done) {
          pollAll();
          m.timer = setInterval(pollAll, 2000);
        }
      }, 2500);
    });
    // 诊断日志: 每 10 秒一条, 仅登录期
    m.diag = setInterval(async () => {
      const w2 = getViewWC();
      if (!w2) return;
      try {
        const u = w2.getURL();
        log('[登录诊断] ' + accountId + ' url=' + u.slice(0, 90));
      } catch (e) {}
    }, 10000);
  }
  // 5 分钟超时(保持待登录状态, 用户可继续扫码或删除)
  setTimeout(() => { if (!m.done) finish('timeout'); }, 5 * 60 * 1000);
}

// 点添加账号: 新建视图, 直接在视图里扫码, 检测到凭证自动转正
function startLoginInView() {
  return new Promise((resolve) => {
    const tempId = 'acct-' + Date.now();
    const accounts = loadAccounts();
    // 编号取现有"账号 N"的最大值+1, 避免并发添加时重名
    let maxN = 0;
    accounts.forEach(a => {
      const m = /^账号\s*(\d+)$/.exec(a.label);
      if (m) { const n = parseInt(m[1], 10); if (n > maxN) maxN = n; }
    });
    const account = {
      id: tempId,
      label: '账号 ' + (maxN + 1),
      color: PALETTE[accounts.length % PALETTE.length],
      note: '',
      addedAt: Date.now(),
      pending: true
    };
    accounts.push(account);
    saveAccounts(accounts);
    markBadge(tempId, 'pending');
    setActiveAccount(tempId);
    log('视图内登录开始: ' + tempId);
    startLoginMonitor(tempId);
    resolve({ id: tempId, label: account.label });
  });
}

// ---------- 保活/掉线检测(强凭证版, 每 45 秒) ----------
function startKeepAlive() {
  let busy = false;
  setInterval(async () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (busy) return;   // 上一轮没跑完就跳过，账号多时不叠加
    busy = true;
    try {
      const accounts = loadAccounts();
      let idx = 0;
      const CONC = 4;   // 最多 4 个账号并发探测，不再串行排队
      const worker = async () => {
        while (idx < accounts.length) {
          const acc = accounts[idx++];
          try {
            // v3.0.2/v3.0.13: 所有账号都复查（含 pending），有强凭证就自动转正
            const r = await detectAccountStatus(acc.id);
            applyDetectResult(acc.id, r);
            // v3.0.7: 套餐信息缺失或已过期时顺手补一次
            const mi = memberInfo.get(acc.id);
            if (!mi || !mi.active || (mi.endTime && mi.endTime < Date.now())) {
              readMemberFromPage(acc.id);
            }
          } catch (e) {}
        }
      };
      await Promise.all(Array.from({ length: Math.min(CONC, accounts.length) }, worker));
    } finally {
      busy = false;
    }
  }, 45000);
}

// ---------- 跨账号完成提醒(v3.0.3) ----------
// 原理(实测, 探针见工作区 notify-probe/):
//   豆包生成回复期间, 输入区会出现 [data-testid="chat_input_local_break_button"](停止生成);
//   它消失即代表本轮回复结束, 正文长度随之定格。
//   实测时间线: 发送后 1.1s 出现 → 5.2s 消失。
// 用主进程统一轮询(而不是页面内 setInterval), 因为后台视图的定时器会被浏览器节流。
const genBusy = new Map();     // accountId -> 侧栏显示的"生成中"
const genDone = new Map();     // accountId -> 有未查看的完成
const genSince = new Map();    // accountId -> 本轮"生成中"起始时间
const genSeen = new Set();     // 本轮是否真的看到过"停止生成"按钮
const genStartLen = new Map(); // accountId -> 本轮生成开始时的正文长度
const genTaskWait = new Map();   // accountId -> {len0, startedAt} 后台长任务等待中
const genSettle = new Map();     // accountId -> {until} 刚结束、正在观察最后一段文案
const genProbing = new Set();  // 正在进行中的探测, 防止堆积
let genTickRunning = false;

const GEN_MIN_DURATION = 1500;      // 短于此的"生成中"视为噪声
const GEN_WARMUP = 8000;            // 视图创建后这段时间内不做完成通知(仍在加载)
const GEN_OPTIMISTIC_GRACE = 3000;  // 回车后等真实信号的宽限期, 超时才回落
const GEN_TASK_MAX_WAIT = 20 * 60 * 1000;  // 后台任务等待上限(实测 5 秒视频约 5 分钟)
// v3.0.11: "停止按钮消失"的时刻早于最后一段话渲染完。
// 若在那一刻只读一次文案, 就会漏掉"大约需要 1-3 分钟…"这种刚出现的任务提示,
// 表现为"提前切走就不转圈、也不提示"。所以结束后先开一个观察窗, 期间文案一出现就转入等待态。
const GEN_SETTLE_MS = 2500;

// 判据只认 [data-testid="chat_input_local_break_button"](停止生成按钮)；
// 文案判定（已提交 / 完成 / 失败）在 gen-state.js，注入脚本由它生成，
// 主进程与测试跑同一份实现。
const GEN_STATE_SCRIPT = genState.buildStateScript();

async function probeGenerating(accountId) {
  const v = viewPool.get(accountId);
  if (!v || v.webContents.isDestroyed()) return null;
  if (genProbing.has(accountId)) return null;   // 上一次还没返回, 本次跳过
  genProbing.add(accountId);
  try {
    return await v.webContents.executeJavaScript(GEN_STATE_SCRIPT, true);
  } catch (e) {
    return null;
  } finally {
    genProbing.delete(accountId);
  }
}

function onGenerateFinished(accountId) {
  const acc = loadAccounts().find(a => a.id === accountId);
  if (!acc) return;
  // 视图刚建好时页面还在加载, 期间的 loading 残留不代表真实生成
  const v = viewPool.get(accountId);
  if (v && v.__createdAt && Date.now() - v.__createdAt < GEN_WARMUP) {
    log('忽略加载期状态跳变: ' + acc.label);
    return;
  }
  // 用户就守在这个账号页面上, 不需要打扰
  if (accountId === activeAccountId) {
    log('生成完成(当前账号, 不提示): ' + acc.label);
    return;
  }
  genDone.set(accountId, true);
  log('后台账号生成完成: ' + acc.label);
  pushToRenderer('account:done', { id: accountId, label: acc.label });
  try {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isFocused()) {
      mainWindow.flashFrame(true);   // 窗口不在前台时闪任务栏
    }
  } catch (e) {}
}

// 侧栏"生成中"状态一变就推给界面。
// v3.0.4 修: 之前只在"完成"时推事件, 开始生成时只改了内存,
// 界面要等别的动作(切号/检测/徽标更新)触发刷新才看到转圈 —— 表现为"转圈要等一会才出来"。
function pushBusy(accountId) {
  pushToRenderer('account:busy', { id: accountId, busy: !!genBusy.get(accountId) });
}
function setGenBusy(accountId, busy) {
  const cur = genBusy.get(accountId) || false;
  if (cur === busy) return false;
  genBusy.set(accountId, busy);
  pushBusy(accountId);
  return true;
}

// 用户按下回车的那一刻先点亮"生成中": 豆包要 1.1s 才渲染出停止按钮, 再等轮询更久。
// 若 3 秒内没等到真实信号(比如输入为空按了回车), 静默回落, 不会误报完成。
function optimisticBusy(accountId) {
  genSeen.delete(accountId);
  genStartLen.delete(accountId);
  genSettle.delete(accountId);
  if (!genBusy.get(accountId)) {
    genSince.set(accountId, Date.now());
    setGenBusy(accountId, true);
  }
}

async function tickGenWatcher() {
  if (genTickRunning) return;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  genTickRunning = true;
  try {
    for (const id of Array.from(viewPool.keys())) {
      const real = await probeGenerating(id);
      if (!real) continue;                 // 视图不可用/正忙, 保持原状态

      // ---- v3.0.10: 后台长任务等待中(视频生成等) ----
      // 实测: 提交后页面会停在"…大约需要 1-3 分钟…视频生成好后我会主动发送给你"，
      // 期间没有任何 DOM 产物，真正的完成信号是正文里多出一句「你的视频生成好了」并伴随正文变长。
      if (genTaskWait.has(id)) {
        const tw = genTaskWait.get(id);
        const grew = real.len - (tw.len0 || 0);
        const failed = real.taskFailed;
        const done = !failed && real.taskDone && grew > 5;
        const overtime = Date.now() - tw.startedAt > GEN_TASK_MAX_WAIT;
        if (done || failed || overtime) {
          genTaskWait.delete(id);
          genSince.delete(id);
          genSeen.delete(id);
          genStartLen.delete(id);
          genSettle.delete(id);
          setGenBusy(id, false);
          if (failed) {
            log('后台任务失败(停止转圈): ' + id +
              ' | 末尾: ' + String(real.tail || '').replace(/\s+/g, ' ').slice(-70));
          } else {
            log((done
              ? '后台任务完成(出现"生成好了"文案, 正文 +' + grew + ')'
              : '后台任务等待超时, 强制收尾') + ': ' + id);
            onGenerateFinished(id);
          }
        }
        continue;   // 等待期间不改 busy, 保持转圈
      }

      if (real.busy && real.inChat) {
        genSeen.add(id);
        if (!genBusy.get(id)) {
          genSince.set(id, Date.now());
          setGenBusy(id, true);
        }
        if (!genStartLen.has(id)) genStartLen.set(id, real.len);   // 记下生成起点正文长度
        continue;
      }

      // 还在"停止按钮"状态但不在具体对话里(首页/设置页) —— 不予采信, 按非生成处理

      // v3.0.9: 这里原本有个"启动恢复"判断(页面尾部有任务话术就恢复转圈),
      // 实测会误伤 —— 页面残留的旧文案会让没在跑任务的账号一直转圈。
      // 按用户要求取消: 只跟踪软件打开之后真实发生的生成过程。
      if (!genBusy.get(id)) continue;      // 本来就不忙, 无事发生

      const seen = genSeen.has(id);
      const dur = Date.now() - (genSince.get(id) || 0);

      // 回车后的乐观态: 真实信号可能还没出现, 先别回落, 否则转圈会闪一下
      if (!seen && dur < GEN_OPTIMISTIC_GRACE) continue;

      const grew = real.len - (genStartLen.get(id) || 0);

      // 1) 明确的"任务已提交"信号 —— 立刻转入后台等待, 转圈不停
      //    已经出现失败文案就别再进等待态, 否则会一直转到 20 分钟超时
      if (real.taskPending && !real.taskDone && !real.taskFailed) {
        genSettle.delete(id);
        genTaskWait.set(id, { len0: real.len, startedAt: Date.now() });
        log('检测到后台任务(已提交, 待产物), 保持转圈: ' + id +
          ' | 末尾: ' + String(real.tail || '').replace(/\s+/g, ' ').slice(-70));
        continue;
      }

      // 2) 刚结束: 先别急着下结论。
      // "停止按钮消失"比最后一段话渲染完更早, 提前切走时那次读取会漏掉任务提示。
      // 观察窗口内只要出现任务话术就转 1) 分支, 否则窗口结束才算真完成。
      const settle = genSettle.get(id);
      if (!settle) {
        genSettle.set(id, { until: Date.now() + GEN_SETTLE_MS });
        log('生成结束, 观察 ' + GEN_SETTLE_MS + 'ms 等末段文案: ' + id);
        continue;
      }
      if (Date.now() < settle.until) continue;
      genSettle.delete(id);

      setGenBusy(id, false);
      genSince.delete(id);
      genSeen.delete(id);
      genStartLen.delete(id);

      if (!seen) { log('乐观状态回落(未检测到生成): ' + id); continue; }
      if (real.taskFailed) {
        log('生成失败(不标完成): ' + id +
          ' | 末尾: ' + String(real.tail || '').replace(/\s+/g, ' ').slice(-70));
        continue;
      }
      if (dur < GEN_MIN_DURATION) { log('忽略极短状态跳变(' + dur + 'ms): ' + id); continue; }
      // 真实生成一定让正文变长; 没变长说明是页面加载残留的按钮状态, 不是真生成
      if (grew < 10) { log('正文未增长(' + grew + ' 字符), 视为加载残留: ' + id); continue; }
      log('生成完成: ' + id + ' | 时长=' + dur + 'ms | 正文 +' + grew +
        ' | 末尾: ' + String(real.tail || '').replace(/\s+/g, ' ').slice(-70));
      onGenerateFinished(id);              // 由"生成中"落到"已完成"
    }
  } finally {
    genTickRunning = false;
  }
}

function startGenWatcher() {
  startAutoReclaim();   // 内存自动回收也在这里起步
  // 动态间隔：只有真有账号在生成、或者在等后台长任务时才用 700ms。
  // 空闲时降到 4 秒 —— tickGenWatcher 会对每个视图做一次 executeJavaScript，
  // 6 个视图 × 每 700ms ≈ 每秒 8.6 次跨进程调用，什么都不干也在耗 CPU。
  const tick = () => {
    const busy = genSince.size > 0 || genTaskWait.size > 0;
    setTimeout(async () => {
      try {
        await tickGenWatcher();
      } catch (e) {
        log('生成轮询异常: ' + (e && e.message));
      }
      tick();
    }, busy ? 700 : 4000);
  };
  tick();
}

// ---------- 会员/套餐识别(v3.0.5) ----------
// 数据来源(实测, 探针 11): 豆包页面自己会请求
//   /alice/commerce/sale/subscription/entry/config/   -> has_active_subscription, membership_display_name
//   /alice/commerce/sale/subscription/quota/summary/  -> current_subscription.sku_key / display.short_name / end_time
// 这两个接口的 URL 带 msToken/a_bogus 签名, 主进程构造不出来, 所以由 member-preload.js
// 在页面主世界钩住 fetch/XHR 把响应存到 window.__MEMBER__, 这里再读取解析。
const memberInfo = new Map();   // accountId -> { active, name, sku, endTime, isGift, checkedAt }
const memberExpiredLogged = new Set();  // 已记录过"套餐过期"的账号, 避免日志刷屏

// v3.0.6: 套餐结果落盘, 下次启动立刻就能显示, 不用干等页面把订阅接口请求完
const MEMBER_CACHE_FILE = path.join(USER_DIR, 'member-cache.json');
function loadMemberCache() {
  try {
    const j = JSON.parse(fs.readFileSync(MEMBER_CACHE_FILE, 'utf-8'));
    let n = 0;
    Object.keys(j || {}).forEach(id => {
      const v = j[id];
      if (v && typeof v === 'object') { memberInfo.set(id, v); if (v.active) n++; }
    });
    if (n) log('套餐缓存已恢复: ' + n + ' 个账号有套餐(启动瞬间即可显示)');
  } catch (e) {}
}
function saveMemberCache() {
  try {
    const o = {};
    memberInfo.forEach((v, k) => { o[k] = v; });
    fs.mkdirSync(USER_DIR, { recursive: true });
    fs.writeFileSync(MEMBER_CACHE_FILE, JSON.stringify(o, null, 2), 'utf-8');
  } catch (e) {}
}
loadMemberCache();

function parseMemberPayload(d) {
  if (!d || (!d.entry && !d.quota)) return null;
  const entry = d.entry && d.entry.data;
  const quota = d.quota && d.quota.data;
  const cs = (quota && quota.current_subscription) || {};
  const mi = (quota && quota.member_info) || {};
  const display = cs.display || {};
  const active = entry && typeof entry.has_active_subscription === 'boolean'
    ? !!entry.has_active_subscription
    : !!mi.hasActiveSubscription;
  const name = (entry && entry.membership_display_name) || display.short_name || display.product_name || '';
  return {
    active: active,
    name: String(name || ''),
    sku: String(cs.sku_key || ''),
    endTime: Number(cs.end_time || 0),
    isGift: !!cs.is_gift
  };
}

async function readMemberFromPage(accountId) {
  const v = viewPool.get(accountId);
  if (!v || v.webContents.isDestroyed()) return null;
  let payload;
  try {
    const raw = await v.webContents.executeJavaScript('JSON.stringify(window.__MEMBER__ || null)', true);
    payload = JSON.parse(raw);
  } catch (e) {
    return null;
  }
  const m = parseMemberPayload(payload);
  if (!m) return null;
  m.checkedAt = Date.now();
  const prev = memberInfo.get(accountId);
  memberInfo.set(accountId, m);
  if (!prev || prev.active !== m.active || prev.name !== m.name || prev.endTime !== m.endTime) {
    const acc = loadAccounts().find(a => a.id === accountId);
    log('套餐识别: ' + (acc ? acc.label : accountId) + ' -> ' +
      (m.active ? (m.name || '有套餐') + (m.sku ? ' [' + m.sku + ']' : '') : '无套餐'));
    saveMemberCache();
    pushToRenderer('badge:update', { id: accountId, status: badges.get(accountId) || 'online' });
  }
  return m;
}

// v3.0.6: 页面订阅接口一返回就能读到, 用短间隔轮询代替"固定等 3 秒 / 9 秒"。
// 拿到结果立刻停, 没拿到最多等 maxMs。
async function waitMemberInfo(accountId, maxMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < (maxMs || 12000)) {
    const m = await readMemberFromPage(accountId);
    if (m) return m;
    await new Promise(r => setTimeout(r, 500));
  }
  return null;
}

// ---------- 删除账号(含分区清理三连兜底 + 待清扫机制) ----------
async function deleteAccountDeep(id) {
  // 1. 清监控与视图(释放句柄)
  clearMonitor(id);
  if (viewPool.has(id)) {
    detachView(viewPool.get(id));
    try { viewPool.get(id).webContents.close(); } catch (e) {}
    viewPool.delete(id);
    if (activeAccountId === id) activeAccountId = null;
  }
  // 2. 清内存态 session 数据
  try {
    const ses = session.fromPartition('persist:' + id);
    await ses.clearStorageData({ storages: ['cookies', 'localstorage', 'indexdb', 'cachestorage'] });
    await ses.clearCache();
  } catch (e) { log('session 清理失败: ' + e.message); }
  await new Promise(r => setTimeout(r, 250));

  // 3. 删分区目录: fs.rmSync → PowerShell .NET → cmd rmdir
  const partDir = path.join(USER_DIR, 'Partitions', id);
  if (!fs.existsSync(partDir)) { log('分区目录不存在: ' + id); return; }
  let cleaned = false;
  try {
    fs.rmSync(partDir, { recursive: true, force: true });
    cleaned = !fs.existsSync(partDir);
  } catch (e1) { log('rmSync 失败: ' + e1.message); }
  if (!cleaned) {
    try {
      const psScript = "$t='" + partDir.replace(/\\/g, '\\\\') + "'; if (Test-Path -LiteralPath $t) { [System.IO.Directory]::Delete($t, $true) }";
      require('child_process').execFileSync('powershell.exe', ['-NoProfile', '-Command', psScript], { stdio: 'ignore', timeout: 10000 });
      cleaned = !fs.existsSync(partDir);
    } catch (e2) {}
  }
  if (!cleaned) {
    try {
      require('child_process').execFileSync('cmd.exe', ['/c', 'rmdir', '/S', '/Q', partDir], { stdio: 'ignore', timeout: 10000 });
      cleaned = !fs.existsSync(partDir);
    } catch (e3) {}
  }
  if (!cleaned) {
    log('三种删除均失败, 记入待清扫: ' + id);
    try {
      const pendFile = path.join(USER_DIR, 'pending-cleanup.json');
      let pend = [];
      if (fs.existsSync(pendFile)) pend = JSON.parse(fs.readFileSync(pendFile, 'utf-8') || '[]');
      if (pend.indexOf(id) < 0) pend.push(id);
      fs.writeFileSync(pendFile, JSON.stringify(pend, null, 2));
    } catch (e4) {}
  } else {
    log('分区已清除: ' + id);
  }
  // 4. 下载目录不再按账号分了(所有文件混在同一个文件夹里),
  //    所以删账号时不能动它 —— 否则会把别的账号下载的文件一起删掉。
}

function sweepPendingCleanups() {
  try {
    const pendFile = path.join(USER_DIR, 'pending-cleanup.json');
    if (!fs.existsSync(pendFile)) return;
    const pend = JSON.parse(fs.readFileSync(pendFile, 'utf-8') || '[]');
    if (!pend.length) return;
    const remaining = [];
    for (const id of pend) {
      const p = path.join(USER_DIR, 'Partitions', id);
      if (fs.existsSync(p)) {
        try { fs.rmSync(p, { recursive: true, force: true }); log('启动清扫分区: ' + id); }
        catch (e) { remaining.push(id); }
      }
    }
    fs.writeFileSync(pendFile, JSON.stringify(remaining, null, 2));
  } catch (e) { log('sweepPendingCleanups 异常: ' + e.message); }
}

// ---------- 推送到渲染层 ----------
function pushToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

// ---------- 主窗口 ----------
function createMainWindow() {
  const b = prefs.winBounds || {};
  mainWindow = new BrowserWindow({
    width: b.width || 1400,
    height: b.height || 900,
    x: (typeof b.x === 'number') ? b.x : undefined,
    y: (typeof b.y === 'number') ? b.y : undefined,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#f5f5f7',
    title: '豆包多开管理器',
    show: false,
    autoHideMenuBar: true,
    icon: path.join(APP_DIR, 'app.ico'),
    webPreferences: {
      preload: path.join(APP_DIR, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  installAppShortcuts(mainWindow.webContents);
  mainWindow.once('ready-to-show', () => { mainWindow.show(); });

  // 尺寸变化同步给激活视图
  const syncBounds = () => {
    if (activeAccountId && viewPool.has(activeAccountId)) {
      try { viewPool.get(activeAccountId).setBounds(getContentBounds()); } catch (e) {}
    }
  };
  mainWindow.on('resize', syncBounds);
  mainWindow.on('maximize', syncBounds);
  mainWindow.on('restore', syncBounds);
  mainWindow.on('enter-full-screen', syncBounds);
  mainWindow.on('leave-full-screen', syncBounds);

  // 记录窗口位置
  const saveBounds = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    prefs.winBounds = mainWindow.getBounds();
    savePrefs();
  };
  mainWindow.on('close', (e) => {
    saveBounds();
    if (prefs.closeToTray && !forceQuitting.value) {
      e.preventDefault();
      // 静默进托盘: 不弹托盘气泡、不出提示音
      mainWindow.hide();
    }
  });
  mainWindow.on('closed', () => { mainWindow = null; activeAccountId = null; });
  mainWindow.loadFile('index.html').catch((e) => log('loadFile 失败: ' + e.message));
}

// ---------- 缩放(作用于豆包页面本身) ----------
function zoomActive(delta) {
  const v = getActiveView();
  if (!v) return;
  let lvl = v.webContents.getZoomLevel();
  let next = delta === 0 ? 0 : Math.max(-4, Math.min(4, lvl + delta));
  v.webContents.setZoomLevel(next);
}

function reloadActiveView() {
  const v = getActiveView();
  if (v) {
    v.__retries = 0;
    v.webContents.loadURL(DOUBAO_URL).catch(() => {});
  }
}

function selectByIndex(i) {
  const accounts = loadAccounts();
  if (i < 0 || i >= accounts.length) return;
  setActiveAccount(accounts[i].id);
  pushToRenderer('active:changed', { id: accounts[i].id });
}

// ---------- 应用菜单 ----------
function showFeedback() {
  ShowMain();
  const mail = 'jianbingdev@163.com';
  const issues = 'https://github.com/' + GH_REPO + '/issues';
  dialog.showMessageBox(mainWindow, {
    type: 'info',
    title: '反馈',
    message: '问题和建议都可以发给我们',
    detail: '邮箱：' + mail + '\nGitHub：' + issues,
    buttons: ['复制邮箱', '打开 GitHub', '关闭'],
    defaultId: 1,
    cancelId: 2,
    noLink: true
  }).then((r) => {
    if (r.response === 0) {
      try { clipboard.writeText(mail); } catch (e) {}
      notifyToast('邮箱已复制：' + mail);
    } else if (r.response === 1) {
      try { shell.openExternal(issues); } catch (e) {}
    }
  }).catch(() => {});
}

// 编辑/视图/切换 三个菜单已移除；原先靠菜单注册的 Ctrl+1..9、Ctrl+R、
// 缩放快捷键改在输入事件里处理，主窗口和每个账号视图各装一份。
function installAppShortcuts(wc) {
  if (!wc) return;
  try {
    wc.on('before-input-event', (e, input) => {
      if (input.type !== 'keyDown' || input.alt || input.meta) return;
      if (input.key === 'F11' && !input.control) {
        e.preventDefault();
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.setFullScreen(!mainWindow.isFullScreen());
        }
        return;
      }
      if (!input.control) return;
      const k = String(input.key || '').toLowerCase();
      if (!input.shift && k >= '1' && k <= '9') {
        e.preventDefault();
        selectByIndex(Number(k) - 1);
        return;
      }
      if (!input.shift && k === 'r') {
        e.preventDefault();
        reloadActiveView();
        return;
      }
      if (input.key === '=' || input.key === '+') {
        e.preventDefault();
        zoomActive(+0.5);
        return;
      }
      if (input.key === '-' || input.key === '_') {
        e.preventDefault();
        zoomActive(-0.5);
        return;
      }
      if (input.key === '0') {
        e.preventDefault();
        zoomActive(0);
      }
    });
  } catch (err) {}
}

function buildAppMenu() {
  const template = [
    {
      label: '文件(&F)',
      submenu: [
        { label: '添加豆包账号', accelerator: 'CmdOrCtrl+N', click: () => pushToRenderer('menu:addAccount') },
        { label: '打开下载目录', click: () => openDownloadFolder() },
        { type: 'separator' },
        { label: '退出', accelerator: 'CmdOrCtrl+Shift+Q', click: () => { forceQuitting.value = true; app.quit(); } }
      ]
    },
    {
      label: '批量发送(&B)...',
      click: () => { ShowMain(); pushToRenderer('menu:broadcast'); }
    },
    {
      label: '设置(&P)',
      accelerator: 'CmdOrCtrl+,',
      click: () => { ShowMain(); pushToRenderer('menu:settings'); }
    },
    {
      label: '检查更新(&U)',
      accelerator: 'CmdOrCtrl+U',
      click: () => { ShowMain(); pushToRenderer('menu:checkUpdate'); }
    },
    {
      label: '帮助(&H)',
      submenu: [
        {
          label: '清理缓存（释放内存）',
          click: async () => {
            ShowMain();
            const n = await reclaimMemory('菜单');
            notifyToast('已清理 ' + n + ' 个账号的缓存');
          }
        },
        {
          label: '更新日志',
          click: () => { ShowMain(); pushToRenderer('menu:changelog'); }
        },
        {
          label: '打开当前账号控制台',
          accelerator: 'CmdOrCtrl+Shift+F12',
          click: () => {
            const v = getActiveView();
            if (!v) { notifyToast('没有已打开的账号页面'); return; }
            try { v.webContents.openDevTools({ mode: 'detach' }); }
            catch (e) {
              log('打开控制台失败: ' + e.message);
              notifyToast('打开控制台失败');
            }
          }
        },
        { type: 'separator' },
        { label: '反馈方式…', click: () => showFeedback() },
        { type: 'separator' },
        {
          label: '关于', click: () => {
            const repoUrl = 'https://github.com/' + GH_REPO;
            dialog
              .showMessageBox(mainWindow, {
                type: 'info',
                title: '关于',
                message: '豆包多开管理器 ' + APP_VERSION_LABEL,
                detail:
                  '数据目录: ' + USER_DIR + '\n\n' +
                  '原理: 使用 Chromium 分区会话隔离各账号,\n不修改豆包官方程序。\n\n' +
                  '开源地址: ' + repoUrl,
                buttons: ['打开项目主页', '关闭'],
                defaultId: 1,
                cancelId: 1,
                noLink: true
              })
              .then((r) => {
                if (r.response === 0) {
                  try { shell.openExternal(repoUrl); } catch (e) {}
                }
              })
              .catch(() => {});
          }
        }
      ]
    }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// 原生菜单栏默认隐藏，侧栏的紧凑按钮打开同一个菜单。
// 不复制菜单动作，避免以后菜单改了、弹窗入口忘了改。
ipcMain.handle('app:menuPopup', (e, x, y) => {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  const menu = Menu.getApplicationMenu();
  if (!menu) return false;
  const px = Math.max(0, Math.round(Number(x) || 0));
  const py = Math.max(0, Math.round(Number(y) || 0));
  menu.popup({ window: mainWindow, x: px, y: py });
  return true;
});

// ---------- 托盘 ----------
function buildTray() {
  try {
    const icoPath = path.join(APP_DIR, 'app.ico');
    tray = new Tray(nativeImage.createFromPath(icoPath));
  } catch (e) {
    tray = new Tray(nativeImage.createEmpty());
  }
  tray.setToolTip('豆包多开管理器');
  tray.on('double-click', () => ShowMain());
  rebuildTrayMenu();
}

function rebuildTrayMenu() {
  if (!tray) return;
  const items = [];
  const accounts = loadAccounts();
  for (const acc of accounts.slice(0, 15)) {
    items.push({
      label: ((badges.get(acc.id) === 'offline' || acc.pending) ? '○ ' : '● ') + acc.label,
      click: () => {
        setActiveAccount(acc.id);
        ShowMain();
      }
    });
  }
  if (accounts.length) items.push({ type: 'separator' });
  items.push({ label: '显示主窗口', click: () => ShowMain() });
  items.push({
    label: '退出',
    click: () => { forceQuitting.value = true; app.quit(); }
  });
  tray.setContextMenu(Menu.buildFromTemplate(items));
}

function ShowMain() {
  if (!mainWindow || mainWindow.isDestroyed()) { createMainWindow(); return; }
  mainWindow.show();
  mainWindow.focus();
}

// ---------- IPC ----------

// ===== 图片多选复制（v4.2.2）=====
// 页面里选中若干图片后按 Ctrl+C，preload 把 URL 列表发过来：
// 主进程逐张下载（必须走主进程，CDN 跨域，页面内 fetch 会被 CORS 拦）→
// 写到 userdata\_clip\ → 以 CF_HDROP（多文件）形式写进剪贴板。
// 用户在微信/资源管理器/豆包输入框里 Ctrl+V 就能全部粘出来。
const CLIP_DIR = path.join(USER_DIR, '_clip');

// 每批复刻写到独立批次目录：上一批的文件可能还被粘贴方（豆包 / 微信 / WPS）占着，
// 覆盖同名文件会 EPERM。目录越攒越多的问题交给 clipStore.prune() 按策略清。
function makeClipBatchDir() {
  for (let i = 0; i < 5; i++) {
    const dir = path.join(CLIP_DIR, clipStore.newBatchName());
    if (fs.existsSync(dir)) continue;
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }
  throw new Error('创建临时目录失败');
}

// 尽力清理旧批次：删不掉的（仍被占用）跳过，不打扰用户。
function pruneClipBatches() {
  try {
    const s = clipStore.prune(CLIP_DIR);
    if (s.deleted || s.legacy) {
      log('清理剪贴板临时图片: ' + s.deleted + ' 批' +
        (s.legacy ? ' + 旧文件 ' + s.legacy + ' 个' : '') +
        (s.failed ? '（' + s.failed + ' 批被占用，跳过）' : ''));
    }
  } catch (err) {
    log('清理剪贴板临时图片失败: ' + ((err && err.message) || err));
  }
}

// 多个文件写进剪贴板；textFile 有值时同时写入 UnicodeText（图片 + 文字）。
// 为什么不用 clipboard.writeBuffer('CF_HDROP')：Electron 的 writeBuffer 走的是
// RegisterClipboardFormat(字符串)，传 "CF_HDROP" 只会注册出一个**同名的自定义格式**，
// 不是系统预定义的 CF_HDROP(15)，资源管理器 / 微信 / 豆包全都读不到（实测过）。
// 所以借 PowerShell 写；纯文件用 Set-Clipboard，混合格式用 WinForms DataObject
// （脚本在 clip-clipboard.js 里拼，必须 -STA）。
// 用 spawn 而不是 execFileSync，避免剪贴板被别的程序占着时把主进程卡住 15 秒。
function writeFilesToClipboard(files, textFile) {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32') {
      // 非 Windows 没有 CF_HDROP，退回单图（够用就行）
      try {
        clipboard.writeImage(nativeImage.createFromPath(files[0]));
        if (textFile) clipboard.writeText(fs.readFileSync(textFile, 'utf8'));
        resolve();
      } catch (e) { reject(e); }
      return;
    }
    const script = clipClipboard.buildSetClipboardScript(files, textFile);
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', script], { windowsHide: true });
    let errText = '';
    if (child.stderr) child.stderr.on('data', (d) => { errText += d.toString(); });
    const timer = setTimeout(() => {
      try { child.kill(); } catch (e) {}
      reject(new Error('写剪贴板超时（剪贴板可能被其他程序占着）'));
    }, 15000);
    child.on('error', (e) => { clearTimeout(timer); reject(new Error('调用 PowerShell 失败: ' + e.message)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error('写剪贴板失败(exit ' + code + '): ' + errText.trim().slice(0, 120)));
    });
  });
}

// 下载单张图片。resolve 出来的扩展名按响应头决定（豆包 CDN 的 URL 常常没有后缀）
function downloadImageTo(url, destBase) {
  return new Promise((resolve, reject) => {
    // data: URL（页面里把 blob 转过来的）直接解码落盘，不用走网络
    if (/^data:/i.test(url)) {
      let meta = '';
      let ext = 'png';
      let buf = null;
      try {
        const comma = url.indexOf(',');
        meta = url.slice(0, comma);
        ext = /svg\+xml/i.test(meta) ? 'svg'
          : (/jpe?g/i.test(meta) ? 'jpg'
          : (/webp/i.test(meta) ? 'webp'
          : (/gif/i.test(meta) ? 'gif' : 'png')));
        buf = Buffer.from(url.slice(comma + 1), 'base64');
      } catch (e) {
        return reject(new Error('data URL 解析失败: ' + e.message));
      }
      if (!buf.length) return reject(new Error('data URL 内容为空'));
      let dest = destBase + '.' + ext;
      try {
        fs.writeFileSync(dest, buf);
      } catch (e) {
        // 目标名可能还被别的程序占着（旧版固定文件名会踩到）：换名再写一次
        if (e.code === 'EPERM' || e.code === 'EACCES' || e.code === 'EBUSY') {
          dest = destBase + '-' + Date.now().toString(36) + '.' + ext;
          try { fs.writeFileSync(dest, buf); }
          catch (e2) { return reject(new Error('写入临时图片失败: ' + e2.message)); }
        } else {
          return reject(new Error('写入临时图片失败: ' + e.message));
        }
      }
      return resolve({ file: dest, bytes: buf.length, type: meta.slice(5, 40) });
    }
    let req;
    try {
      req = net.request({ method: 'GET', url, redirect: 'follow' });
    } catch (e) {
      return reject(new Error('地址无效: ' + e.message));
    }
    // CDN 校验 Referer，不带的话会 403
    req.setHeader('User-Agent', CHROME_UA);
    req.setHeader('Referer', 'https://www.doubao.com/');
    req.setHeader('Accept', 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8');

    let settled = false;
    let ws = null;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      try { req.abort(); } catch (e) {}
      if (ws) { try { ws.destroy(); } catch (e) {} }
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    req.on('response', (res) => {
      if (res.statusCode >= 400) {
        res.on('data', () => {});
        return fail(new Error('HTTP ' + res.statusCode));
      }
      const ctRaw = res.headers['content-type'];
      const ct = Array.isArray(ctRaw) ? ctRaw[0] : (ctRaw || '');
      let ext = 'jpg';
      if (/png/i.test(ct)) ext = 'png';
      else if (/webp/i.test(ct)) ext = 'webp';
      else if (/gif/i.test(ct)) ext = 'gif';
      const dest = destBase + '.' + ext;

      ws = fs.createWriteStream(dest);
      let bytes = 0;
      res.on('data', (c) => { bytes += c.length; });
      res.pipe(ws);
      ws.on('finish', () => {
        if (settled) return;
        settled = true;
        // 太小基本可以确定不是图片（比如错误页）
        if (bytes < 64) return reject(new Error('响应只有 ' + bytes + ' 字节，不是有效图片'));
        resolve({ file: dest, bytes: bytes, type: ct });
      });
      ws.on('error', (e) => fail(new Error('写入失败: ' + e.message)));
      res.on('error', (e) => fail(new Error('接收失败: ' + e.message)));
    });
    req.on('error', (e) => fail(e));
    req.end();
  });
}

// 规范化传入的图片 URL：只留 https、去重、一次最多 30 张
function normalizeImageUrls(urls) {
  const src = (Array.isArray(urls) ? urls : [])
    .filter((u) => typeof u === 'string' && (/^https:\/\//i.test(u) || /^data:image\//i.test(u)));
  return Array.from(new Set(src)).slice(0, 30);
}

// 把一批 URL 下载到 dir（下载前先清空）。返回 { files, errors }
async function fetchImagesTo(dir, urls, tag) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
  fs.mkdirSync(dir, { recursive: true });
  const files = [];
  const errors = [];
  for (let i = 0; i < urls.length; i++) {
    const base = path.join(dir, String(i + 1).padStart(2, '0'));
    try {
      const r = await downloadImageTo(urls[i], base);
      files.push(r.file);
      log(tag + ': 第 ' + (i + 1) + ' 张 ' + humanSize(r.bytes) + ' ' + r.type);
    } catch (err) {
      errors.push('第 ' + (i + 1) + ' 张: ' + err.message);
      log(tag + '失败: 第 ' + (i + 1) + ' 张 ' + err.message);
    }
  }
  return { files: files, errors: errors };
}

// 本地时间戳，用于给下载目录命名（group 一批图片）
function localStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' +
    p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

ipcMain.handle('images:copy', async (e, urls, text) => {
  try {
    const uniq = normalizeImageUrls(urls);
    if (!uniq.length) return { ok: false, error: '没有可复制的图片' };
    // 文字和图片同时进剪贴板（用户勾选「连同文字」才有）；上限防超长。
    const note = String(text == null ? '' : text).trim().slice(0, 20000);
    // 每批独立目录：不覆盖上一批（可能正被粘贴方占着），旧批次交给 prune 清
    const dir = makeClipBatchDir();
    const r = await fetchImagesTo(dir, uniq, '图片复制');
    if (!r.files.length) return { ok: false, error: r.errors[0] || '全部下载失败' };

    let textFile = null;
    if (note) {
      textFile = path.join(dir, 'text.txt');
      fs.writeFileSync(textFile, note, 'utf8');
    }
    await writeFilesToClipboard(r.files, textFile);
    log('图片已写入剪贴板: ' + r.files.length + ' 张' + (note ? ' + 文字 ' + note.length + ' 字' : '') +
      ' → ' + path.basename(dir) + (r.errors.length ? '（失败 ' + r.errors.length + '）' : ''));
    pruneClipBatches();
    return { ok: true, action: 'copy', count: r.files.length, failed: r.errors.length,
      text: !!note, errors: r.errors };
  } catch (err) {
    log('图片复制整体失败: ' + ((err && err.message) || err));
    return { ok: false, error: (err && err.message) || String(err) };
  }
});

// 只复制文字：不落盘、不碰图片批次，直接写 UnicodeText。
ipcMain.handle('text:copy', (e, text) => {
  const note = String(text == null ? '' : text).trim().slice(0, 20000);
  if (!note) return { ok: false, error: '没有可复制的文字' };
  try {
    clipboard.writeText(note);
    log('文字已写入剪贴板: ' + note.length + ' 字');
    return { ok: true, action: 'copyText', chars: note.length };
  } catch (err) {
    log('文字复制失败: ' + ((err && err.message) || err));
    return { ok: false, error: (err && err.message) || String(err) };
  }
});

// 批量下载：不碰剪贴板，直接落盘到「下载目录\图片-<时间戳>\」
ipcMain.handle('images:download', async (e, urls) => {
  try {
    const uniq = normalizeImageUrls(urls);
    if (!uniq.length) return { ok: false, error: '没有可下载的图片' };
    const baseDir = getDownloadDir();
    if (!baseDir) return { ok: false, error: '没有可用的下载目录，请在设置里指定' };

    const dir = path.join(baseDir, '图片-' + localStamp());
    const r = await fetchImagesTo(dir, uniq, '图片下载');
    if (!r.files.length) return { ok: false, error: r.errors[0] || '全部下载失败' };

    log('图片已下载: ' + r.files.length + ' 张 → ' + dir);
    return { ok: true, action: 'download', count: r.files.length, failed: r.errors.length, dir: dir, errors: r.errors };
  } catch (err) {
    log('图片下载整体失败: ' + ((err && err.message) || err));
    return { ok: false, error: (err && err.message) || String(err) };
  }
});

// 侧栏宽度：拖动时每帧调一次（persist 为空），松手时才落盘
ipcMain.handle('ui:sidebar', (e, w, persist) => {
  const width = Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, Math.round(Number(w) || SIDEBAR_WIDTH)));
  SIDEBAR_WIDTH = width;
  if (activeAccountId && viewPool.has(activeAccountId)) {
    try { viewPool.get(activeAccountId).setBounds(getContentBounds()); } catch (err) {}
  }
  if (persist) { prefs.sidebarWidth = width; savePrefs(); }
  return width;
});

// ---------- 聚合搜索：并发搜所有账号（4.2.6 之后的新功能）----------
// 实测：后台视图（不可见）也能搜，单账号 30~50ms 出结果，所以直接并发，不用排队。
// 时间窗口计算放在主进程做，渲染层只取结果：sandboxed preload 不能 require 本地模块，
// 这样能保证全项目只有 page-search.js 一份时间规则。
ipcMain.handle('search:plan', (e, keyword) => pageSearch.planSearchQueries(keyword));
ipcMain.handle('search:timeWindow', (e, mode, fromYm, toYm) =>
  pageSearch.timeWindow(mode, fromYm, toYm));

// 缓存完整时的快速预览：只读缓存，不碰页面。渲染层拿到后先上屏，
// 随后仍然跑完整的 search:all（新消息照常实时补，最终用实时结果覆盖）。
ipcMain.handle('search:cacheFast', (e, keyword, opts) => {
  const kw = String(keyword == null ? '' : keyword).trim();
  if (!kw || !prefs.searchCache) return null;
  const o = opts || {};
  const fromTs = Number.isFinite(o.fromTs) ? o.fromTs : null;
  const list = loadAccounts().filter((a) => !a.pending);
  if (!list.length) return null;
  let store;
  try { store = loadSearchCache(); } catch (err) { return null; }
  const results = [];
  for (const a of list) {
    const cb = searchCache.findBucket(store, a.id, kw);
    // 必须“所有账号”的缓存都完整覆盖当前窗口，不能只拿一个账号的缓存冒充全量。
    if (!cb || !cb.complete) return null;
    if (fromTs == null) {
      if (cb.coverFrom != null) return null;
    } else if (cb.coverFrom != null && fromTs < cb.coverFrom) {
      return null;
    }
    results.push({
      accountId: a.id, label: a.label, color: a.color || '#4F86F7',
      ok: true, why: '', expanded: false,
      deep: { exhausted: true, capped: false, fast: true },
      items: searchCache.cacheOnlyItems(store, a.id, kw, [], { literal: true })
    });
  }
  return { ok: true, cacheFast: true, keyword: kw, total: list.length, results: results };
});

let searchSeq = 0;
let searchChain = Promise.resolve();

// 账号级操作锁：搜索和跳转都要摸同一个豆包搜索面板，必须互斥。
// 跳转优先：新跳转进来先取消该账号正在跑的搜索，等当前阶段退出后接管。
const accountOps = new Map();
function accountOp(id) {
  let st = accountOps.get(id);
  if (!st) {
    st = { chain: Promise.resolve(), active: null };
    accountOps.set(id, st);
  }
  return st;
}
async function acquireAccountOp(id, kind, preemptSearch) {
  const st = accountOp(id);
  if (preemptSearch && st.active && st.active.kind === 'search') st.active.cancel = true;
  const prev = st.chain;
  let releaseGate;
  const gate = new Promise((r) => { releaseGate = r; });
  st.chain = prev.then(() => gate);
  await prev;
  const op = {
    kind: kind,
    cancel: false,
    cancelled: () => op.cancel,
    release: () => {
      if (st.active === op) st.active = null;
      releaseGate();
    }
  };
  st.active = op;
  return op;
}

// 关掉账号页上残留的豆包搜索浮层。搜索脚本自己要靠列表翻页、全程不关面板，
// 所以搜过的每个账号都会留一个开着的浮层，切号时正好盖在对话区上。
// 账号正在跳转/搜索时跳过（跳转结束自己会关），关不掉也不报错，只记日志。
async function closeSearchPanel(accountId, waitMs) {
  const st = accountOp(accountId);
  if (st.active) return null;
  const op = await new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) { settled = true; resolve(null); }
    }, waitMs == null ? 300 : waitMs);
    acquireAccountOp(accountId, 'panel', false).then((got) => {
      if (settled) { got.release(); return; }   // 超时后才拿到锁，直接还回去
      settled = true;
      clearTimeout(timer);
      resolve(got);
    });
  });
  if (!op) return null;
  try {
    const v = viewPool.get(accountId);
    if (!v || !v.webContents || v.webContents.isDestroyed()) return true;
    try {
      const r = await v.webContents.executeJavaScript(pageSearch.fillClosePanelScript(), true);
      return !!(r && r.panelClosed);
    } catch (err) {
      return false;   // 页面正在导航，脚本被打断属正常
    }
  } finally {
    op.release();
  }
}

async function closeSearchPanels(accountIds) {
  const rs = await Promise.all((accountIds || []).map((id) => closeSearchPanel(id)));
  const bad = rs.filter((x) => x === false).length;
  const skipped = rs.filter((x) => x === null).length;
  if (bad || skipped) log('关搜索面板: 未关 ' + bad + ' 个, 跳过 ' + skipped + ' 个');
  return bad;
}

ipcMain.handle('search:all', async (e, keyword, opts) => {
  const kw = String(keyword == null ? '' : keyword).trim();
  if (!kw) return { ok: false, why: 'empty', total: 0, results: [] };
  // 搜索也串行：用户快速换词时，旧搜索可能还在某个账号上翻页/等面板，
  // 新搜索直接进去会把输入框和结果列表搅在一起（实测 stale / wrong-input，
  // 账号整组读不出来）。新搜索先把旧搜索标记为过期，旧的在阶段间立刻收手，
  // 等它退出后再开始，避免两个搜索同时操作同一个视图。
  const seq = ++searchSeq;
  const prev = searchChain;
  let releaseSearch;
  searchChain = new Promise((r) => { releaseSearch = r; });
  const stale = () => seq !== searchSeq;
  await prev;
  try {
    if (stale()) return { ok: false, why: 'superseded', total: 0, results: [] };
    const o = opts || {};
  const fromTs = Number.isFinite(o.fromTs) ? o.fromTs : null;
  const list = loadAccounts().filter((a) => !a.pending);
  const total = list.length;
  // 先把账号清单推下去：渲染层据此预建所有分组，避免先到的账号独占画面
  pushToRenderer('search:start', {
    keyword: kw,
    total: total,
    accounts: list.map((a) => ({ accountId: a.id, label: a.label, color: a.color || '#4F86F7' }))
  });
  pushToRenderer('search:progress', { done: 0, total: total });

  // 档2 缓存先行：搜索一开始就把「这个词」的缓存结果推下去，重搜秒出内容（标「缓存」）。
  // 随后实时结果边搜边覆盖/补充，实时永远优先——新消息仍然来自实时，不受影响。
  let seedStore = null;   // 本轮开始时的缓存快照：首屏预读 + 缓存续搜的覆盖判断都用它
  if (prefs.searchCache) {
    try {
      seedStore = loadSearchCache();
      const seed = [];
      for (const a of list) {
        const items = searchCache.cacheOnlyItems(seedStore, a.id, kw, [], { literal: true });
        if (items.length) seed.push({ accountId: a.id, label: a.label, color: a.color || '#4F86F7', items: items });
      }
      if (seed.length) pushToRenderer('search:cached', { keyword: kw, accounts: seed });
    } catch (err) {
      log('缓存预读失败（不影响搜索）: ' + ((err && err.message) || err));
    }
  }

  const exec = async (acc, script) => {
    const v = viewPool.get(acc.id);
    try {
      if (!v || !v.webContents || v.webContents.isDestroyed()) return { ok: false, why: 'no-view' };
      return await v.webContents.executeJavaScript(script, true);
    } catch (err) {
      return { ok: false, why: (err && err.message) || String(err) };
    }
  };

  // 搜到一批就推一批：渲染层不用等最慢的账号，也不用猜「加载完了没」。
  // 每个 chunk 是该账号**当前的完整 items**，渲染层直接替换即可。
  const pushPartial = (acc, stage, items, ok, opt) => {
    const o = opt || {};
    pushToRenderer('search:partial', {
      keyword: kw,
      accountId: acc.id,
      label: acc.label,
      color: acc.color || '#4F86F7',
      total: total,
      stage: stage,
      items: pageSearch.normalizeItems(items),
      ok: !!ok,
      why: o.why || '',
      done: !!o.done,
      retry: !!o.retry,
      exhausted: !!o.exhausted,
      capped: !!o.capped
    });
  };

  const runAccount = async (acc) => {
    const rec = {
      accountId: acc.id, label: acc.label, color: acc.color || '#4F86F7',
      items: [], ok: false, why: '', expanded: false, settled: 0, r1: null, r2: null
    };
    const op = await acquireAccountOp(acc.id, 'search', false);
    const dead = () => stale() || op.cancelled();
    try {
    if (dead()) { rec.why = 'superseded'; return rec; }
    const r1 = await exec(acc, pageSearch.fillStage1Script(kw));
    rec.r1 = r1;
    if (dead()) { rec.why = 'superseded'; return rec; }
    if (!(r1 && r1.ok)) {
      rec.why = (r1 && r1.why) || 'stage1-failed';
      if (rec.why === 'wrong-input') {
        log('搜索「' + kw + '」→ ' + acc.label + ' 输入框里是 ' +
          JSON.stringify((r1 && r1.inputVal) || '') + '，不读结果');
      } else {
        log('搜索「' + kw + '」→ ' + acc.label + ' 第一阶段失败: ' + rec.why +
          (r1 && r1.total != null ? ' 结果数=' + r1.total : ''));
      }
      pushPartial(acc, 1, [], false, { why: rec.why, done: true });
      return rec;
    }
    const first = pageSearch.mergeSearchStages(r1.base, null, false);
    rec.items = first.items;
    rec.ok = true;
    pushPartial(acc, 1, first.items, true, { done: false });   // 首屏先上去

    const r2 = await exec(acc, pageSearch.fillStage2Script(kw));
    rec.r2 = r2;
    if (dead()) { rec.why = 'superseded'; return rec; }
    const merged = pageSearch.mergeSearchStages(r1.base, r2 && r2.msg, !!(r2 && r2.expanded));
    rec.items = merged.items;
    rec.expanded = merged.expanded;
    rec.settled = (r2 && r2.settled) || 0;
    rec.why = (r2 && r2.why) || '';
    pushPartial(acc, 2, merged.items, true, { done: false });   // 第一页先上屏

    // 缓存续搜：上次这个词已经把「当前窗口」内的历史搜全了（complete），
    // 这次只需要在「上次最新一条」之上找新消息；一旦实时翻到那个边界，剩下的历史直接用缓存。
    // 历史消息不会变，所以不必每次把几百条重新翻一遍。
    let fastMaxTs = null;
    if (seedStore) {
      const cb = searchCache.findBucket(seedStore, acc.id, kw);
      const covered = cb && cb.complete &&
        (cb.coverFrom == null || (fromTs != null && fromTs >= cb.coverFrom));
      if (covered) {
        for (const it of cb.items) {
          if (it.ts != null && (fastMaxTs == null || it.ts > fastMaxTs)) fastMaxTs = it.ts;
        }
      }
    }
    const lastTsOf = (arr) => {
      if (!arr || !arr.length) return null;
      const last = arr[arr.length - 1];
      return pageSearch.parseMessageTime(last && last.c, Date.now());
    };

    // 阶段三：逐页加载更多。50 条只是豆包「查看全部」的第一页，
    // 派发一次 scroll 事件就会再给 50 条。每页单独一次注入 → 每页推一批，
    // 保持「边搜边显示」；连续三页不增长就是真的到底了。
    //
    // 自适应扩容：只要还在长，软截止就一直往后延；硬兜底 200 页 / 60 秒每账号。
    // 缓存续搜：翻到「上次最新一条」之下就停，后面的历史由缓存补，不再深挖。
    const DEEP_HARD_PAGES = 200;
    const DEEP_HARD_MS = 60000;
    const t0 = Date.now();
    let deadline = t0 + 15000;
    let stall = 0, pages = 0, crossedWindow = false, brokeErr = false, reachedCached = false;
    let lastMsg = (r2 && Array.isArray(r2.msg)) ? r2.msg : [];
    // 阶段二这一屏如果已经翻过了缓存边界，说明新消息都在上面，深挖一页都不用
    if (fastMaxTs != null) {
      const ts2 = lastTsOf(lastMsg);
      if (ts2 != null && ts2 < fastMaxTs) reachedCached = true;
    }
    while (!reachedCached && pages < DEEP_HARD_PAGES && Date.now() < deadline && Date.now() - t0 < DEEP_HARD_MS && stall < 3 && !crossedWindow) {
      if (dead()) { rec.why = 'superseded'; break; }
      const r3 = await exec(acc, pageSearch.fillStage3Script(kw));
      if (dead()) { rec.why = 'superseded'; break; }
      if (!(r3 && r3.ok)) { brokeErr = true; break; }
      pages++;
      if (r3.grown && Array.isArray(r3.items) && r3.items.length > lastMsg.length) {
        lastMsg = r3.items;
        const m3 = pageSearch.mergeSearchStages(r1.base, lastMsg, true);
        rec.items = m3.items;
        rec.expanded = true;
        rec.settled = lastMsg.length;
        pushPartial(acc, 3, m3.items, true, { done: false });
        stall = 0;
        // 还在长：软截止往后延（最多到 60 秒硬上限），让大词真正搜到底
        deadline = Math.max(deadline, Math.min(t0 + DEEP_HARD_MS, Date.now() + 8000));
        // 翻到缓存边界：再往下都是上次已经存过的历史，停
        if (fastMaxTs != null) {
          const ts3 = lastTsOf(lastMsg);
          if (ts3 != null && ts3 < fastMaxTs) { reachedCached = true; break; }
        }
        // 结果是按时间倒序的：这一页最末一条已经早于窗口起点，
        // 后面的只会更老，可以提前收工，不必把几百条老消息都拉回来。
        if (fromTs != null) {
          const ts = lastTsOf(lastMsg);
          if (ts != null && ts < fromTs) crossedWindow = true;
        }
      } else {
        stall++;
      }
    }
    // 缓存续搜到达边界也算「这次该拿的都拿了」
    const exhausted = stall >= 3 || crossedWindow || reachedCached;
    const hitLimit = pages >= DEEP_HARD_PAGES || Date.now() >= deadline || Date.now() - t0 >= DEEP_HARD_MS;
    const capped = !exhausted && (hitLimit || brokeErr);
    rec.deep = { pages: pages, exhausted: exhausted, capped: capped, fast: reachedCached };
    pushPartial(acc, 3, rec.items, true, {
      done: true, exhausted: exhausted, capped: capped
    });
    return rec;
    } finally {
      op.release();
    }
  };

  const recs = await Promise.all(list.map(runAccount));
  if (stale()) return { ok: false, why: 'superseded', total: 0, results: [] };

  // 深度加载之后各账号条数本来就会差很多（有的 463 条、有的 120 条），
  // 不能再拿「比别人少」当异常。只有连第一页 50 条都没读到的账号才补跑。
  let retried = 0;
  const laggards = recs.filter((x) => x.ok && x.settled < 20);
  if (laggards.length) {
    retried = laggards.length;
    await Promise.all(laggards.map(async (rec) => {
      const acc = list.find((a) => a.id === rec.accountId);
      await new Promise((r) => setTimeout(r, 250));
      const again = await exec(acc, pageSearch.fillStage2Script(kw));
      const before = (rec.r2 && Array.isArray(rec.r2.msg)) ? rec.r2.msg.length : 0;
      if (again && again.ok && Array.isArray(again.msg) && again.msg.length > before) {
        const merged = pageSearch.mergeSearchStages(rec.r1.base, again.msg, !!again.expanded);
        rec.items = merged.items;
        rec.expanded = merged.expanded;
        rec.settled = again.settled || 0;
        pushPartial(acc, 2, merged.items, true, { done: true, retry: true });
      }
    }));
  }
  // 第一阶段就失败的账号（页面没就绪），用一次性脚本再试一遍
  const failed = recs.filter((x) => !x.ok);
  if (failed.length) {
    await Promise.all(failed.map(async (rec) => {
      const acc = list.find((a) => a.id === rec.accountId);
      await new Promise((r) => setTimeout(r, 300));
      const again = await exec(acc, pageSearch.fillSearchScript(kw));
      if (again && again.ok) {
        rec.items = again.items || [];
        rec.ok = true;
        rec.why = '';
        rec.expanded = !!again.expanded;
        pushPartial(acc, 2, rec.items, true, { done: true, retry: true });
      } else {
        log('搜索「' + kw + '」→ ' + (acc && acc.label) + ' 补搜仍失败: ' +
          ((again && again.why) || 'unknown'));
      }
    }));
  }
  // 读到 0 条的账号也补一刀：可能是面板没触发/渲染慢，别把「有结果」误报成 0 条
  // （实测「柜子/提示词」首发 0、复测几百条；「视频」一个账号首发 0）。
  const emptyRecs = recs.filter((x) => x.ok && x.items.length === 0);
  if (emptyRecs.length) {
    retried += emptyRecs.length;
    await Promise.all(emptyRecs.map(async (rec) => {
      const acc = list.find((a) => a.id === rec.accountId);
      const again = await exec(acc, pageSearch.fillSearchScript(kw));
      if (again && again.ok && Array.isArray(again.items) && again.items.length > 0) {
        rec.items = again.items;
        rec.expanded = !!again.expanded;
        rec.settled = again.items.length;
        rec.deep = null;   // 兜底结果不保证深挖完整，缓存不标「搜全」
        pushPartial(acc, 2, rec.items, true, { done: true, retry: true });
      }
    }));
  }
  if (stale()) return { ok: false, why: 'superseded', total: 0, results: [] };

  // 保持账号原有顺序，避免并发回来的顺序乱跳
  const order = new Map(list.map((a, i) => [a.id, i]));
  recs.sort((a, b) => (order.get(a.accountId) || 0) - (order.get(b.accountId) || 0));
  const out = recs.map((x) => ({
    accountId: x.accountId,
    label: x.label,
    color: x.color,
    ok: x.ok,
    why: x.why,
    expanded: x.expanded,
    deep: x.deep || null,
    items: x.ok ? pageSearch.normalizeItems(x.items) : []
  }));
  if (stale()) return { ok: false, why: 'superseded', total: 0, results: [] };
  // 档2 本地缓存（默认关）：实时结果已经完整跑完，这里只做两件事——
  // ① 把这次搜到的条目积累进缓存；② 把「这次实时没返回、但以前搜到过」的旧条目补回来。
  // 实时条目永远在前、永远优先，新消息一定来自实时，不会出现「只有旧内容、新的不加载」。
  let cacheAdded = 0;
  let cacheWritten = 0;   // 本次实时结果写进缓存的唯一条数（含刷新）
  let cacheNew = 0;       // 其中本地原来没有、真正新增的条数
  if (prefs.searchCache) {
    try {
      const store = loadSearchCache();
      searchCache.pruneAccounts(store, list.map((a) => a.id));
      const now = Date.now();
      for (const g of out) {
        if (!g.ok) {
          // 实时没读出来的账号别整组丢掉：缓存里如果有这个词的旧结果，
          // 仍然补回来并标「缓存」，否则用户会看到「搜索中还有账号3 → 搜完消失」。
          // 账号仍保持 ok:false，界面会同时提示「N 个账号没读出来」。
          const only = searchCache.cacheOnlyItems(store, g.accountId, kw, g.items, { literal: true });
          if (only.length) { g.items = g.items.concat(only); cacheAdded += only.length; }
          continue;
        }
        const beforeBucket = searchCache.findBucket(store, g.accountId, kw);
        const beforeN = beforeBucket ? beforeBucket.items.length : 0;
        // 本次实时结果里有多少个唯一签名，就是这次「写进缓存」的条数
        const uniq = new Set();
        for (const it of g.items) if (it.sig) uniq.add(it.sig);
        cacheWritten += uniq.size;
        // 先建桶并记录「这次覆盖到哪（coverFrom）、是否搜全（complete）」，
        // 供下次「缓存续搜」判断能不能到边界就停；随后 addItems 若因超量淘汰会把 complete 作废。
        searchCache.addItems(store, g.accountId, kw, [], now);
        const cb = searchCache.findBucket(store, g.accountId, kw);
        if (cb) {
          cb.complete = !!(g.deep && g.deep.exhausted && !g.deep.capped);
          cb.coverFrom = (fromTs == null) ? null : fromTs;
        }
        // 只把字面条目写进缓存：跨词混进来的噪声、纯语义命中都不落桶
        const literalItems = g.items.filter((it) => searchCache.isLiteralItem(it, kw));
        searchCache.addItems(store, g.accountId, kw, literalItems, now);
        const afterBucket = searchCache.findBucket(store, g.accountId, kw);
        const afterN = afterBucket ? afterBucket.items.length : 0;
        cacheNew += Math.max(0, afterN - beforeN);
        const only = searchCache.cacheOnlyItems(store, g.accountId, kw, g.items, { literal: true });
        if (only.length) { g.items = g.items.concat(only); cacheAdded += only.length; }
      }
      saveSearchCache(store);
    } catch (err) {
      log('搜索缓存写入失败（不影响本次结果）: ' + ((err && err.message) || err));
    }
  }
  // 结果已经全部拿到、写进缓存，现在才关各账号的搜索浮层：
  // 关早了 stage3 就没列表可翻。跳转中的账号跳过，跳转脚本结束时自己会关。
  await closeSearchPanels(list.map((a) => a.id));
  const hits = out.filter((x) => x.items.length);
  const deepPages = recs.reduce((n, x) => n + ((x.deep && x.deep.pages) || 0), 0);
  const deepCapped = recs.filter((x) => x.deep && x.deep.capped).length;
  const deepFast = recs.filter((x) => x.deep && x.deep.fast).length;
  log('聚合搜索「' + kw + '」: ' + hits.length + '/' + total + ' 个账号有结果, 共 ' +
    out.reduce((n, x) => n + x.items.length, 0) + ' 条, 展开 ' +
    out.filter((x) => x.expanded).length + ' 个, 深挖 ' + deepPages + ' 页' +
    (deepCapped ? ' (到上限 ' + deepCapped + ' 个)' : '') +
    (deepFast ? ', 缓存续搜 ' + deepFast + ' 个' : '') +
    (retried ? ', 补搜 ' + retried + ' 个' : '') +
    (cacheAdded ? ', 缓存补 ' + cacheAdded + ' 条' : '') +
    (prefs.searchCache ? ', 写入缓存 ' + cacheWritten + ' 条(新增 ' + cacheNew + ')' : ''));
  return { ok: true, keyword: kw, total: total, results: out,
    cache: prefs.searchCache ? { written: cacheWritten, added: cacheNew } : null };
  } finally {
    releaseSearch();
  }
});

// 点结果 → 切账号 → 重放「搜关键词 + 点第 N 条」→ 等高亮
// 同一账号的跳转必须串行：用户连续点两条结果时，两条跳转会在同一个搜索面板里
// 一个翻页、一个重新搜索，候选词和结果列表互相踩。每次跳转发一个令牌，新请求
// 先把页面令牌改掉，旧跳转的脚本在翻页/点击前看到不一致就立刻退出（superseded）。
let jumpSeq = 0;
const jumpChains = new Map();          // accountId -> { latest, chain }
ipcMain.handle('search:jump', async (e, payload) => {
  const p = payload || {};
  const kw = String(p.keyword == null ? '' : p.keyword).trim();
  const index = Math.max(0, Math.floor(Number(p.index) || 0));
  const sig = String(p.sig == null ? '' : p.sig);
  const accountId = p.accountId;
  if (!accountId || !kw) return { ok: false, why: 'bad-args' };
  const acc = loadAccounts().find((a) => a.id === accountId);
  if (!acc) return { ok: false, why: 'no-account' };

  const seq = ++jumpSeq;
  let st = jumpChains.get(accountId);
  if (!st) { st = { latest: 0, chain: Promise.resolve() }; jumpChains.set(accountId, st); }
  st.latest = seq;
  const stale = () => st.latest !== seq;
  // 新请求先改页面令牌：旧脚本可能正卡在翻页/等刷新里，不能等它自己结束。
  try {
    const v0 = viewPool.get(accountId);
    if (v0 && v0.webContents && !v0.webContents.isDestroyed()) {
      v0.webContents.executeJavaScript('window.__dbJumpToken=' + JSON.stringify(String(seq)), true).catch(() => {});
    }
  } catch (err) {}

  const job = async () => {
    const op = await acquireAccountOp(accountId, 'jump', true);
    try {
    if (stale()) return { ok: false, why: 'superseded' };
    if (!setActiveAccount(accountId)) return { ok: false, why: 'switch-failed' };
    const v = viewPool.get(accountId);
    if (!v || !v.webContents || v.webContents.isDestroyed()) return { ok: false, why: 'no-view' };
    try {
      await v.webContents.executeJavaScript('window.__dbJumpToken=' + JSON.stringify(String(seq)), true);
    } catch (err) {}
    if (stale()) return { ok: false, why: 'superseded' };
    await new Promise((r) => setTimeout(r, 300));
    // 深结果只靠原关键词重搜时，可能只加载前几十条就找不到（误报 item-gone）。
    // 现在一次准备 2~3 个候选词（上下文 → 去符号上下文 → 标题），谁都只看前 2 页：
    // 前一个搜不出来 / 翻两页没找到，就自动换下一个，最后才回原词深翻兜底。
    const runJump = async (query, idx, via, opts) => {
      try {
        return await v.webContents.executeJavaScript(pageSearch.fillJumpScript(query, idx, via, sig, opts), true);
      } catch (err) {
        // 点了结果会立刻导航，脚本 promise 常被中断，属正常
        log('跳转脚本被导航中断: ' + err.message);
        return { ok: true, navigated: true, by: 'nav' };
      }
    };
    const attempts = pageSearch.buildJumpAttempts(kw, sig, index, p.via);
    const CAND_BUDGET_MS = 16000;             // 候选阶段总共别超过 16 秒，剩下交给原词深翻
    const tCand = Date.now();
    const staleRetried = new Set();
    let jump = null, used = attempts[attempts.length - 1];
    for (const a of attempts) {
      if (stale()) return { ok: false, why: 'superseded' };
      if (a.tag !== '原词' && Date.now() - tCand > CAND_BUDGET_MS) {
        log('候选换词已用 ' + Math.round((Date.now() - tCand) / 1000) + ' 秒，跳过剩余候选，直接回原词');
        continue;
      }
      used = a;
      const tAttempt = Date.now();
      const opts = {
        loose: a.loose, onlyMsg: a.onlyMsg, expandMsg: a.expandMsg, maxPages: a.maxPages,
        deepMs: a.deepMs, waitMs: a.waitMs, time: p.time, token: String(seq)
      };
      jump = await runJump(a.q, a.idx, a.via, opts);
      if (stale()) return { ok: false, why: 'superseded' };
      // 面板偶尔关不干净 / 没刷新：同一候选强开一次再试，别直接判死
      if (jump && jump.ok === false && (jump.why === 'stale' || jump.why === 'panel-stuck') && !staleRetried.has(a.tag)) {
        staleRetried.add(a.tag);
        log((a.tag === '原词' ? '原词' : '候选[' + a.tag + ']') + ' 面板没刷新(' + jump.why + ')' +
          (jump.prevVal || jump.inputVal ? ' 输入=' + JSON.stringify(jump.inputVal || '') + ' 原值=' + JSON.stringify(jump.prevVal || '') : '') +
          '，强开一次重试');
        await new Promise((r) => setTimeout(r, 600));
        if (stale()) return { ok: false, why: 'superseded' };
        jump = await runJump(a.q, a.idx, a.via, opts);
        if (stale()) return { ok: false, why: 'superseded' };
      }
      if (!(jump && jump.ok === false)) break;
      if (a.tag !== '原词') {
        log('候选[' + a.tag + ']「' + a.q + '」没命中(' + (jump.why || '?') + ')，' +
          (jump.total == null ? '' : '总数=' + jump.total + '，') +
          '翻 ' + (jump.deepPages || 0) + ' 页，用时 ' + ((Date.now() - tAttempt) / 1000).toFixed(1) + ' 秒，继续下一个');
      }
    }
    if (stale()) return { ok: false, why: 'superseded' };
    // 记清楚这一跳到底靠什么命中的：sig=按内容找到，index=退回下标（可能漂）
    try {
      const jj = jump || {};
      log('跳转「' + kw + '」→ ' + (acc.label || accountId) +
        ' idx=' + index + ' via=' + (p.via || 'all') +
        ' 查询=' + used.tag + (used.q !== kw ? '「' + used.q + '」' : '') +
        ' 命中=' + (jj.by || '?') + (jj.at == null ? '' : ' at=' + jj.at) +
        (jj.total == null ? '' : ' 总数=' + jj.total) +
        (jj.expanded ? ' 已展开' : '') +
        ' 落点=' + (jj.landed === false ? '否' : '是') +
        (jj.retried ? ' 补点过' : '') +
        (jj.clickedConnected === false ? ' 节点游离' : '') +
        (jj.navigated ? ' 已导航' : '') +
        (jj.ok === false ? ' 失败=' + (jj.why || '?') : '') +
        (jj.panelClosed === false ? ' 面板未收' : ''));
    } catch (err) {}
    // 脚本明确报失败（item-gone / no-expand / no-entry…）时，别对用户说「已跳转」。
    // 导航中断走的是上面 catch 分支，那里算成功，不受影响。
    const jumpOk = !(jump && jump.ok === false);
    if (!jumpOk) {
      return { ok: false, why: (jump && jump.why) || 'jump-failed', jump: jump, highlight: null };
    }
    // 高亮是锦上添花：不阻塞返回，页面加载完它自己会滚过去并描边。
    // 结果回推渲染层，好让提示语说人话（「已定位到关键词」/「首屏没找到」）。
    try {
      const wc = v.webContents;
      setTimeout(() => {
        try {
          if (stale()) return;
          if (!wc || wc.isDestroyed()) return;
          wc.executeJavaScript(pageSearch.fillHighlightScript(kw, pageSearch.highlightFragments(sig)), true)
            .then((hr) => {
              if (stale()) return;
              log('高亮「' + kw + '」: ' + (hr && hr.ok
                ? (hr.exact ? '片段命中' : '关键词命中')
                : '没找到(' + ((hr && hr.why) || '?') + ')'));
              pushToRenderer('search:highlight', {
                accountId: accountId, keyword: kw,
                ok: !!(hr && hr.ok), exact: !!(hr && hr.exact), why: (hr && hr.why) || ''
              });
            })
            .catch(() => {});
        } catch (err) {}
      }, 700);
    } catch (err) {}
    return { ok: true, jump: jump, highlight: null };
    } finally {
      op.release();
    }
  };
  const run = st.chain.then(job, job);
  st.chain = run.then(() => {}, () => {});
  return run;
});

// 档2 缓存开关：读状态 / 开关 / 清空。合并显示在 search:all 里做，渲染层不直接读缓存。
ipcMain.handle('search:cacheGet', () => ({
  enabled: !!prefs.searchCache,
  stats: searchCache.stats(loadSearchCache())
}));
ipcMain.handle('search:cacheSet', (e, enabled) => {
  prefs.searchCache = !!enabled;
  savePrefs();
  // 关掉只是不再积累 / 补充，盘上数据留着，重新打开还能用；要彻底删走 cacheClear
  return { enabled: prefs.searchCache, stats: searchCache.stats(loadSearchCache()) };
});
ipcMain.handle('search:cacheClear', () => {
  saveSearchCache(searchCache.emptyStore());
  // 清空要真清：原子写入会留一份 .bak 备份，不删等于旧消息还躺在盘上
  try { fs.rmSync(SEARCH_CACHE_FILE + '.bak', { force: true }); } catch (e) {}
  try { fs.rmSync(SEARCH_CACHE_FILE + '.tmp', { force: true }); } catch (e) {}
  return { ok: true, stats: { buckets: 0, items: 0 } };
});

ipcMain.handle('accounts:list', () => {
  const accounts = loadAccounts();
  const now = Date.now();
  return accounts.map(a => {
    const m = memberInfo.get(a.id);
    // v3.0.7: 缓存的套餐可能已经过期(账号掉线/页面没加载出来时刷不到新数据)。
    // end_time 过了就不显示, 宁可空着也不能挂着过期会员误导人。
    // endTime 为 0 表示没有明确到期时间, 这种情况下保留显示。
    const expired = !!(m && m.active && m.endTime && m.endTime < now);
    if (expired && !memberExpiredLogged.has(a.id)) {
      memberExpiredLogged.add(a.id);
      log('套餐已过期, 不再显示: ' + a.label + ' (到期 ' +
        new Date(m.endTime).toLocaleString('zh-CN') + ')');
    }
    return Object.assign({}, a, {
      active: a.id === activeAccountId,
      badge: a.pending ? 'pending' : (badges.get(a.id) || 'online'),
      done: !!genDone.get(a.id),     // 后台已完成、尚未查看
      busy: !!genBusy.get(a.id),     // 正在生成
      // 有套餐才返回, 侧栏据此在名字旁边显示小字
      plan: (m && m.active && !expired)
        ? { name: m.name || '套餐', sku: m.sku, endTime: m.endTime, checkedAt: m.checkedAt }
        : null
    });
  });
});
ipcMain.handle('accounts:add', async () => await startLoginInView());
ipcMain.handle('accounts:select', (e, id) => {
  setActiveAccount(id);
  // 切过去顺手收掉残留的搜索浮层（搜索被换词/关窗打断时会留下）。
  // 不等它：切号要跟手；跳转/搜索正在这个账号上跑时该函数会自己跳过。
  closeSearchPanel(id).catch(() => {});
  return true;
});

// 在当前账号里打开豆包分享链接；分享页出现「和豆包继续聊」时自动点一下。
// 只允许 doubao.com 的 /thread/ 或 /chat/，避免把带 preload 的视图导航到外部站点。
const SHARE_CONTINUE_SCRIPT = `(() => {
  if (window.__dbShareHandled) return 'skip';
  window.__dbShareHandled = true;
  const chatReady = () => /^\\/chat\\//.test(location.pathname) && !!document.querySelector('[contenteditable="true"]');
  let tries = 0;
  const tick = () => {
    if (chatReady()) return;
    const btns = document.querySelectorAll('button,[role="button"]');
    for (const b of btns) {
      const t = (b.textContent || '').trim();
      const r = b.getBoundingClientRect();
      if (r.width > 0 && /继续聊|继续对话/.test(t)) { b.click(); return; }
    }
    tries++;
    if (tries < 40) setTimeout(tick, 400);
  };
  tick();
  return 'started';
})()`;

ipcMain.handle('link:open', (e, raw, accountId) => {
  const parsed = shareLink.normalizeShareLink(raw);
  if (!parsed.ok) return parsed;
  const accounts = loadAccounts();
  const wantId = (typeof accountId === 'string') ? accountId : '';
  let acc = null;
  if (wantId) {
    acc = accounts.find((a) => a.id === wantId) || null;
    if (!acc) return { ok: false, error: '所选账号不存在，请刷新后再试' };
  } else if (activeAccountId) {
    acc = accounts.find((a) => a.id === activeAccountId) || null;
  }
  if (!acc) return { ok: false, error: '先在左侧选择一个账号' };
  // 指定账号和当前激活不一致时先切过去，确保链接真的落在用户选中的账号里。
  if (acc.id !== activeAccountId) {
    setActiveAccount(acc.id);
    log('打开分享链接前切号: ' + acc.label);
  }
  const view = viewPool.get(acc.id);
  if (!view || !view.webContents || view.webContents.isDestroyed()) {
    return { ok: false, error: '当前账号页面还没准备好，稍后再试' };
  }
  const wc = view.webContents;
  log('打开分享链接: ' + acc.label + ' ' + parsed.url);
  wc.loadURL(parsed.url)
    .then(() => wc.executeJavaScript(SHARE_CONTINUE_SCRIPT, true))
    .then((state) => {
      if (state === 'started') log('分享页自动继续: ' + acc.label);
    })
    .catch((err) => {
      log('打开分享链接失败: ' + acc.label + ' ' + (err && err.message));
      notifyToast('打开分享链接失败：' + ((err && err.message) || err));
    });
  return { ok: true, account: acc.label, url: parsed.url };
});
// ---------- 批量发送（把同一段话发到多个账号）----------
// ⚠️ 必须逐个切到前台再注入，原因：豆包输入框是 ProseMirror，靠焦点决定是否处理 paste。
// 后台视图里 executeJavaScript 能跑，但 paste 事件会被吞掉。
// 实测 5 个视图同时注入，只有当前可见的那个成功（文本 12 字符，其余全是 0）。
let broadcastState = { running: false, abort: false };
// 支持中途取消的等待：传了 shouldAbort 就每 100ms 检查一次。
// 原来批量发送在账号间隔里干等 gap 秒，点了停止也要等完才响应。
function sleepMs(ms, shouldAbort) {
  if (typeof shouldAbort !== 'function') return new Promise((r) => setTimeout(r, ms));
  return new Promise((resolve) => {
    const t0 = Date.now();
    const tick = () => {
      if (shouldAbort()) return resolve('aborted');
      if (Date.now() - t0 >= ms) return resolve('done');
      setTimeout(tick, 100);
    };
    tick();
  });
}

// 逐张注入：每次 executeJavaScript 只带一张图。
// 原来是把所有图的 base64 内联进一个脚本串，图一多峰值内存直接顶爆
// （2026-10-29 日志：child-process-gone type=Utility reason=crashed，整个程序重启）。
function injectOneImage(it) {
  return `(() => {
  try {
    const ed = document.querySelector('[contenteditable="true"]');
    if (!ed) return { ok: false, err: '找不到输入框（可能没登录）' };
    const bin = atob(${JSON.stringify(it.b64)});
    const arr = new Uint8Array(bin.length);
    for (let k = 0; k < bin.length; k++) arr[k] = bin.charCodeAt(k);
    const file = new File([arr], ${JSON.stringify(it.name)}, { type: ${JSON.stringify(it.mime)} });
    const dt = new DataTransfer();
    dt.items.add(file);
    ed.focus();
    ed.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    return { ok: true };
  } catch (e) {
    return { ok: false, err: e.message };
  }
})()`;
}

function injectText(text) {
  return `(() => {
  try {
    const ed = document.querySelector('[contenteditable="true"]');
    if (!ed) return { ok: false, err: '找不到输入框' };
    const dt = new DataTransfer();
    dt.setData('text/plain', ${JSON.stringify(text)});
    ed.focus();
    ed.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    return { ok: true };
  } catch (e) {
    return { ok: false, err: e.message };
  }
})()`;
}

// 点发送，然后看输入框是否清空（清空 = 真的发出去了）
async function clickSendAndVerify(wc) {
  const r = await wc.executeJavaScript(`(() => {
    const ed = document.querySelector('[contenteditable="true"]');
    if (!ed) return { ok: false, err: '找不到输入框' };
    const area = ed.closest('[class*="rounded-dbx"]') || ed.parentElement;
    const btns = [...area.querySelectorAll('button')].filter((b) => b.offsetParent !== null && !b.disabled);
    const sendBtn = btns[btns.length - 1];
    if (!sendBtn) return { ok: false, err: '找不到发送按钮' };
    sendBtn.click();
    return { ok: true };
  })()`, true);
  if (!r || !r.ok) return r || { ok: false, err: '点击发送失败' };
  await sleepMs(1000);
  const chk = await wc.executeJavaScript(`(() => {
    const ed = document.querySelector('[contenteditable="true"]');
    return { len: ed ? (ed.innerText || '').trim().length : -1 };
  })()`, true);
  const left = chk ? chk.len : -1;
  return { ok: left === 0, err: left === 0 ? '' : '点了发送但输入框没清空' };
}

// 一个账号的完整流程：聚焦 → 逐张图 → 文本 → 等上传 → 发送
async function runBroadcastOnAccount(view, text, images) {
  const wc = view.webContents;
  if (!wc || wc.isDestroyed()) return { ok: false, err: '视图已销毁' };

  const focused = await wc.executeJavaScript(`(() => {
    const ed = document.querySelector('[contenteditable="true"]');
    if (!ed) return false;
    ed.focus();
    const s2 = window.getSelection();
    const rg = document.createRange();
    rg.selectNodeContents(ed);
    rg.collapse(false);
    s2.removeAllRanges();
    s2.addRange(rg);
    return true;
  })()`, true);
  if (!focused) return { ok: false, err: '找不到输入框（可能没登录）' };

  for (let i = 0; i < images.length; i++) {
    const r = await wc.executeJavaScript(injectOneImage(images[i]), true);
    if (!r || !r.ok) {
      return { ok: false, err: '第 ' + (i + 1) + ' 张图失败: ' + ((r && r.err) || '') };
    }
    await sleepMs(900);   // 等这张传上去再粘下一张，顺序才稳
  }

  if (text) {
    const r = await wc.executeJavaScript(injectText(text), true);
    if (!r || !r.ok) return { ok: false, err: '文本注入失败: ' + ((r && r.err) || '') };
    await sleepMs(700);
  }

  // 图片上传是异步的，多等一会儿再点发送
  await sleepMs(images.length ? 1800 : 300);

  const sent = await clickSendAndVerify(wc);
  return { ok: sent.ok, err: sent.err || '', imgs: images.length };
}

// 给一批图片路径生成缩略图（拖拽进来的文件走这里，不弹系统对话框）
ipcMain.handle('broadcast:thumbnails', async (e, paths) => {
  const list = Array.isArray(paths) ? paths.slice(0, 50) : [];
  const thumbs = list.map((fp) => {
    try {
      const im = nativeImage.createFromPath(fp);
      if (im.isEmpty()) return '';
      return im.resize({ width: 96, height: 96, quality: 'good' }).toDataURL();
    } catch (err) {
      return '';
    }
  });
  return { ok: true, paths: list, thumbs };
});

ipcMain.handle('broadcast:pickImages', async () => {
  try {
    const r = await dialog.showOpenDialog(mainWindow, {
      title: '选择要发送的图片（按下面的顺序发给豆包）',
      filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'] }],
      properties: ['openFile', 'multiSelections']
    });
    if (r.canceled || !r.filePaths.length) return { ok: false, canceled: true };
    // 顺手做个 96px 缩略图给界面预览用（主窗口是 file:// 页面，
    // 直接 <img src=file://...> 受 webSecurity 限制，转 dataURL 最省事）
    const thumbs = r.filePaths.map((fp) => {
      try {
        const im = nativeImage.createFromPath(fp);
        if (im.isEmpty()) return '';
        return im.resize({ width: 96, height: 96, quality: 'good' }).toDataURL();
      } catch (e) {
        return '';
      }
    });
    return { ok: true, paths: r.filePaths, names: r.filePaths.map((x) => path.basename(x)), thumbs };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('accounts:broadcast', async (e, payload) => {
  if (broadcastState.running) return { ok: false, error: '已有群发任务在跑' };
  const ids = Array.isArray(payload && payload.ids) ? payload.ids : [];
  const text = String((payload && payload.text) || '').trim();
  const gap = Math.max(3000, Number((payload && payload.gap) || 6000));
  const imgPaths = Array.isArray(payload && payload.images) ? payload.images : [];
  if (!ids.length) return { ok: false, error: '没选账号' };
  if (!text && !imgPaths.length) return { ok: false, error: '内容和图片都是空的' };

  // 图片读成 base64（按选择顺序），一次读好给所有账号复用
  const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp' };
  const images = [];
  let totalBytes = 0;
  for (const ip of imgPaths) {
    try {
      let buf = null;
      let mime = 'image/jpeg';
      // 压缩后再传：原图 base64 塞进 executeJavaScript 会把 Utility 进程撑爆
      // （2026-10-29 实测：群发大图后 child-process-gone type=Utility reason=crashed，
      //  整个程序跟着重启）。长边压到 1600、转 JPEG 85，体积通常降到原来的 1/5 以下。
      try {
        const im = nativeImage.createFromPath(ip);
        if (!im.isEmpty()) {
          const sz = im.getSize();
          const maxEdge = 2560;
          const scale = Math.min(1, maxEdge / Math.max(sz.width || 1, sz.height || 1));
          const out = scale < 1
            ? im.resize({ width: Math.round(sz.width * scale), height: Math.round(sz.height * scale), quality: 'good' })
            : im;
          buf = out.toJPEG(92);
        }
      } catch (e) {}
      if (!buf || !buf.length) {
        buf = fs.readFileSync(ip);
        mime = MIME[String(path.extname(ip).slice(1)).toLowerCase()] || 'image/png';
      }
      totalBytes += buf.length;
      images.push({ name: path.basename(ip), mime, b64: buf.toString('base64') });
    } catch (err) {
      return { ok: false, error: '读图失败: ' + path.basename(ip) };
    }
  }
  if (totalBytes > 24 * 1024 * 1024) {
    return { ok: false, error: '图片总大小超过 24MB（压缩后），请少选几张' };
  }
  log('群发准备: ' + ids.length + ' 个账号, ' + images.length + ' 张图');

  const prev = activeAccountId;
  broadcastState.running = true;
  broadcastState.abort = false;
  const results = [];
  log('群发开始: ' + ids.length + ' 个账号, 间隔 ' + gap + 'ms');
  try {
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      const acc = loadAccounts().find((a) => a.id === id);
      const label = acc ? acc.label : id;
      if (broadcastState.abort) {
        results.push({ id, label, ok: false, err: '已取消' });
        continue;
      }
      pushToRenderer('broadcast:progress', { index: i, total: ids.length, id, label, phase: 'switching' });
      let r = { ok: false, err: '未知' };
      try {
        setActiveAccount(id);
        await sleepMs(1000);   // 等视图挂上来、页面渲染稳定，太快 paste 会落空
        const view = viewPool.get(id);
        if (!view) throw new Error('视图不存在');
        r = await runBroadcastOnAccount(view, text, images);
      } catch (err) {
        r = { ok: false, err: err.message || String(err) };
      }
      results.push({ id, label, ok: !!(r && r.ok), err: (r && r.err) || '' });
      log('群发 ' + label + ': ' + ((r && r.ok) ? '成功' : '失败 ' + ((r && r.err) || '')));
      pushToRenderer('broadcast:progress', {
        index: i, total: ids.length, id, label, phase: 'done',
        ok: !!(r && r.ok), err: (r && r.err) || ''
      });
      if (i < ids.length - 1 && !broadcastState.abort) await sleepMs(gap, () => broadcastState.abort);
    }
  } finally {
    broadcastState.running = false;
    if (prev) {
      try { setActiveAccount(prev); } catch (err) {}
    }
    // 兜底：群发中途反复切视图，个别视图可能留在"不可见"或空页面状态。
    // 这里统一把当前视图恢复成可见，并检查页面是否还活着。
    try {
      if (mainWindow && !mainWindow.isDestroyed()) {
        const cv = getActiveView();
        if (cv) {
          cv.setBounds(getContentBounds());
          try { cv.setVisible(!isUiModalOpen()); } catch (err) {}
          const wc2 = cv.webContents;
          if (wc2 && !wc2.isDestroyed() && !wc2.isLoading() && wc2.getURL() === '') {
            wc2.loadURL(DOUBAO_URL);
          }
        }
      }
    } catch (err) { log('群发收尾恢复视图失败: ' + err.message); }
    log('群发结束');
  }
  return { ok: true, results };
});

// 检测账号：新建一个对话，发一句「你好豆包」。
// 长时间不用的账号再发消息时，豆包可能要求输验证码 —— 走一遍发消息流程就能暴露出来。
ipcMain.handle('accounts:detect', async (e, payload) => {
  if (broadcastState.running) return { ok: false, error: '已有任务在跑' };
  const ids = Array.isArray(payload && payload.ids) ? payload.ids : [];
  const gap = Math.max(2000, Number((payload && payload.gap) || 4000));
  if (!ids.length) return { ok: false, error: '没选账号' };

  const prev = activeAccountId;
  broadcastState.running = true;
  broadcastState.abort = false;
  const results = [];
  log('检测账号开始: ' + ids.length + ' 个');
  try {
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      const acc = loadAccounts().find((a) => a.id === id);
      const label = acc ? acc.label : id;
      if (broadcastState.abort) {
        results.push({ id, label, ok: false, err: '已取消' });
        continue;
      }
      pushToRenderer('broadcast:progress', { index: i, total: ids.length, id, label, phase: 'switching' });
      let r = { ok: false, err: '未知' };
      try {
        setActiveAccount(id);
        await sleepMs(700);
        const view = viewPool.get(id);
        if (!view) throw new Error('视图不存在');
        const wc = view.webContents;
        if (!wc || wc.isDestroyed()) throw new Error('页面已关闭');

        await wc.loadURL(DOUBAO_URL);   // 新建对话 = 回首页
        await sleepMs(2500);            // 等输入框渲染出来

        r = await runBroadcastOnAccount(view, '你好豆包', []);
      } catch (err) {
        r = { ok: false, err: err.message || String(err) };
      }
      results.push({ id, label, ok: !!(r && r.ok), err: (r && r.err) || '' });
      pushToRenderer('broadcast:progress', {
        index: i, total: ids.length, id, label, phase: 'done',
        ok: !!(r && r.ok), err: (r && r.err) || ''
      });
      if (i < ids.length - 1 && !broadcastState.abort) await sleepMs(gap, () => broadcastState.abort);
    }
  } finally {
    broadcastState.running = false;
    if (prev) { try { setActiveAccount(prev); } catch (err) {} }
    log('检测账号结束');
  }
  return { ok: true, results };
});

ipcMain.handle('accounts:broadcastAbort', () => {
  broadcastState.abort = true;
  return true;
});

ipcMain.handle('accounts:rename', (e, payload) => {
  const accounts = loadAccounts();
  const acc = accounts.find(a => a.id === payload.id);
  if (acc) { acc.label = String(payload.label).trim().slice(0, 20); saveAccounts(accounts); }
  return accounts;
});
async function deleteAccountFull(id) {
  const accounts = loadAccounts().filter(a => a.id !== id);
  saveAccounts(accounts);
  badges.delete(id);
  nameAttempts.delete(id);
  genBusy.delete(id);
  accountLastActive.delete(id);
  accountLastReclaim.delete(id);
  pageRefreshDue.delete(id);
  genDone.delete(id);
  genSince.delete(id);
  genSeen.delete(id);
  genStartLen.delete(id);
  genTaskWait.delete(id);
  genSettle.delete(id);
  memberInfo.delete(id);
  saveMemberCache();
  await deleteAccountDeep(id);
  rebuildTrayMenu();
  return accounts;
}

ipcMain.handle('accounts:delete', async (e, id) => deleteAccountFull(id));

// 批量删除（侧栏管理态用）：逐个走同一套清理，单个失败不影响其它
ipcMain.handle('accounts:deleteMany', async (e, ids) => {
  const list = (Array.isArray(ids) ? ids : []).filter(Boolean);
  let ok = 0;
  for (const id of list) {
    try { await deleteAccountFull(id); ok++; }
    catch (err) { log('批量删除失败 ' + id + ': ' + err.message); }
  }
  log('批量删除账号: 成功 ' + ok + '/' + list.length);
  return { ok, total: list.length, ids: list };
});

// 拖动排序：只改 accounts.json 的数组顺序，不动会话/视图池/登录态
ipcMain.handle('accounts:reorder', (e, ids) => {
  const before = loadAccounts();
  const after = reorderAccounts(before, ids);
  // 双保险：纯函数本身不丢账号，这里再挡一次「数量变了就不保存」
  if (after.length !== before.length) {
    log('[!] 顺序重排后数量变化 ' + before.length + ' -> ' + after.length + '，已放弃本次保存');
    return { ok: false, ids: before.map((a) => a.id) };
  }
  saveAccounts(after);
  pushToRenderer('accounts:changed');
  log('账号顺序已调整: ' + after.map((a) => a.label).join(' > '));
  return { ok: true, ids: after.map((a) => a.id) };
});

// ---------- 账号右键菜单：刷新页面 / 刷新账号 / 删除 ----------
// 左下角 toast（渲染进程统一渲染）
function notifyToast(text) {
  try { pushToRenderer('toast', text); } catch (e) {}
}

function reloadAccountPage(id, silent) {
  const v = viewPool.get(id);
  const acc = loadAccounts().find((a) => a.id === id);
  const label = acc ? acc.label : id;
  if (!v) {
    log('刷新失败(无视图): ' + label);
    if (!silent) notifyToast('刷新失败：视图不存在');
    return;
  }
  const wc = v.webContents;
  if (!wc || wc.isDestroyed()) {
    log('刷新失败(页面已关闭): ' + label);
    if (!silent) notifyToast('刷新失败：页面已关闭');
    return;
  }

  // 无论手动还是定时，刷新一次就重新计 4 小时，避免检查器每分钟重复刷同一账号
  schedulePageRefresh(id);
  let done = false;
  const onLoaded = () => {
    if (done) return;
    done = true;
    if (!silent) notifyToast('已刷新页面：' + label);
    log((silent ? '定时刷新页面' : '刷新页面') + '完成: ' + label);
  };
  try { wc.once('did-finish-load', onLoaded); } catch (e) {}
  try {
    wc.reload();
  } catch (e) {
    log('刷新页面失败: ' + e.message);
    if (!silent) notifyToast('刷新页面失败: ' + e.message);
    return;
  }
  // 15 秒还没加载完就不再提示（页面可能卡在加载中）
  setTimeout(() => {
    try { wc.removeListener('did-finish-load', onLoaded); } catch (e) {}
  }, 15000);
}

// 定时刷新空闲账号页面：登录久了豆包会话容易降智，每 4 小时换一份干净页面。
// 当前窗口聚焦且停在某个账号上时，视为“正在使用”，不刷它；切走/最小化 2 分钟后补刷。
// 搜索、跳转、生成、群发进行中的账号也跳过，等下一轮检查。
// 刷新前检查有没有未发送内容：有文字或待发附件就不刷，等下一轮
const PAGE_DRAFT_SCRIPT = `(() => {
  const ed = document.querySelector('[contenteditable="true"]');
  if (!ed) return { draft: false };
  const er = ed.getBoundingClientRect();
  if (!er.width) return { draft: false };
  if (String(ed.innerText || '').trim()) return { draft: true, reason: 'text' };
  const near = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.top < er.top + 4 && r.bottom > er.top - 420;
  };
  const del = Array.from(document.querySelectorAll('svg[aria-label="delete"]')).some(near);
  const card = Array.from(document.querySelectorAll('div[class*="card-i_"]'))
    .some((c) => near(c) && c.querySelector('[data-testid="mdbox_image"],svg[aria-label="delete"]'));
  return { draft: del || card, reason: del || card ? 'attachment' : '' };
})()`;

async function pageHasDraft(id) {
  const view = viewPool.get(id);
  const wc = view && view.webContents;
  if (!wc || wc.isDestroyed()) return false;
  try {
    const r = await Promise.race([
      wc.executeJavaScript(PAGE_DRAFT_SCRIPT, true),
      new Promise((res) => setTimeout(() => res(null), 3000))
    ]);
    if (r === null) return true;            // 检查超时：宁可不刷，也不清草稿
    return !!(r && r.draft);
  } catch (e) {
    log('刷新前草稿检查失败(本轮跳过): ' + id + ' ' + e.message);
    return true;
  }
}

function startPageAutoRefresh() {
  log('定时刷新页面已启用: 每 4 小时刷新空闲账号（使用中/忙碌/有草稿跳过）');
  setInterval(async () => {
    try {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      const focused = mainWindow.isFocused();
      const accounts = loadAccounts().filter((a) => !a.pending);
      const entries = [];
      for (const a of accounts) {
        const v = viewPool.get(a.id);
        if (!v || !v.webContents || v.webContents.isDestroyed()) continue;
        entries.push({
          id: a.id,
          dueAt: pageRefreshDue.get(a.id) || 0,
          inUse: a.id === activeAccountId && focused,
          busy: !!(accountOp(a.id).active) || !!genBusy.get(a.id) || genTaskWait.has(a.id) ||
            !!broadcastState.running,
          lastActiveAt: accountLastActive.get(a.id) || 0
        });
      }
      const due = refreshPlan.planRefresh(entries, {
        minIdleMs: PAGE_REFRESH_MIN_IDLE_MS,
        max: 2
      });
      for (const id of due) {
        const acc = accounts.find((a) => a.id === id);
        if (await pageHasDraft(id)) {
          pageRefreshDue.set(id, Date.now() + 10 * 60 * 1000);
          log('定时刷新跳过(有未发送草稿): ' + (acc ? acc.label : id));
          continue;
        }
        log('定时刷新空闲账号页面: ' + (acc ? acc.label : id));
        reloadAccountPage(id, true);
      }
    } catch (e) {
      log('定时刷新检查失败: ' + e.message);
    }
  }, 60 * 1000);
}

// ---------- 内存回收 ----------
// 清的是 HTTP 缓存（图片/JS 那部分），不动 cookie 和 localStorage，登录态不受影响。
// 以前每 5 分钟把所有账号都清一遍，缓存永远冷、切到闲置账号要重下资源（卡一下）。
// 现在自动回收只挑“空闲 ≥1 小时、且 2 小时内没清过”的少量账号；手动回收仍清全部。
async function reclaimMemory(reason, opts) {
  const o = opts || {};
  const now = Date.now();
  let targets = [];
  for (const [id, v] of viewPool) {
    if (!v || !v.webContents || v.webContents.isDestroyed()) continue;
    targets.push({ id: id, v: v });
  }
  if (o.idleOnly) {
    const ids = reclaimPlan.planReclaim(targets.map((t) => ({
      id: t.id,
      active: t.id === activeAccountId,
      lastActiveAt: accountLastActive.get(t.id) || 0,
      lastClearedAt: accountLastReclaim.get(t.id) || 0
    })), { now: now, idleMs: o.idleMs, cooldownMs: o.cooldownMs, max: o.max });
    const want = new Set(ids);
    targets = targets.filter((t) => want.has(t.id));
    if (!targets.length) return 0;   // 没有合格目标：静默，不刷日志
  }
  let n = 0;
  const idleNotes = [];
  for (const t of targets) {
    try {
      await t.v.webContents.session.clearCache();
      accountLastReclaim.set(t.id, now);
      n++;
      idleNotes.push(Math.round((now - (accountLastActive.get(t.id) || 0)) / 60000) + '分钟');
    } catch (e) {}
  }
  log('内存回收(' + reason + ')：清理 ' + n + ' 个账号的会话缓存' +
    (o.idleOnly && idleNotes.length ? '（空闲 ' + idleNotes.join(' / ') + '）' : ''));
  return n;
}

ipcMain.handle('app:reclaim', async () => {
  const sessions = await reclaimMemory('手动');
  return { ok: true, sessions };
});

// 自动回收：每 5 分钟看一次总内存，超过 3GB 就清一轮
function startAutoReclaim() {
  setInterval(async () => {
    try {
      const metrics = app.getAppMetrics();
      let totalMB = 0;
      for (const m of metrics) {
        const kb = (m.memory && m.memory.workingSetSize) || 0;
        totalMB += kb / 1024;
      }
      if (totalMB > 3000) {
        await reclaimMemory('自动', { idleOnly: true, max: 1 });
      }
    } catch (e) {
      log('自动回收检查失败: ' + e.message);
    }
  }, 5 * 60 * 1000);
}

ipcMain.handle('accounts:contextMenu', (e, id) => {
  const acc = loadAccounts().find((a) => a.id === id);
  if (!acc) return false;
  const menu = Menu.buildFromTemplate([
    {
      label: '刷新页面',
      click: () => reloadAccountPage(id)
    },
    {
      label: '刷新账号',
      click: () => {
        // 彻底重建这个账号的视图（连 WebContents 一起换新），
        // 页面本身卡死 / 白屏 / 渲染进程出问题时用这个，不用重启整个软件
        try { recreateView(id, true); log('刷新账号: ' + acc.label); } catch (err) { log('刷新账号失败: ' + err.message); }
      }
    },
    { type: 'separator' },
    {
      label: '删除账号…',
      // 二次确认交给渲染进程做（原生 dialog 的按钮改不了颜色/宽度）
      click: () => pushToRenderer('accounts:confirmDelete', { id, label: acc.label })
    }
  ]);
  menu.popup({ window: mainWindow });
  return true;
});
ipcMain.handle('accounts:detectName', async (e, id) => {
  const list = loadAccounts();
  const acc = list.find(a => a.id === id);
  if (!acc || acc.pending) return { ok: false, msg: '账号待登录' };
  const v = viewPool.get(id);
  if (!v || v.webContents.isDestroyed()) return { ok: false, msg: '请先切换到该账号(视图未加载)' };
  try {
    const res = await v.webContents.executeJavaScript(DETECT_NAME_SCRIPT, true);
    const name = res && res.name ? String(res.name).trim() : '';
    if (name) {
      acc.label = name;
      saveAccounts(list);
      pushToRenderer('account:ready', { id, label: name });
      return { ok: true, name };
    }
    return { ok: false, msg: '未能从页面识别到昵称(' + (res ? res.source : '?') + ')' };
  } catch (err) { return { ok: false, msg: err.message }; }
});
// v3.0.2 新增: 手动检测账号在线状态(逐个查, 含待登录账号)
ipcMain.handle('accounts:checkAll', async () => {
  const accounts = loadAccounts();
  const details = [];
  for (const acc of accounts) {
    const r = await detectAccountStatus(acc.id);
    const brief = applyDetectResult(acc.id, r);
    if (brief) details.push(brief);
  }
  const online = details.filter(x => x.online).length;
  log('手动检测全部账号: ' + online + '/' + details.length + ' 在线');
  return {
    total: details.length,
    online,
    notOnline: details.length - online,
    details
  };
});
ipcMain.handle('accounts:checkOne', async (e, id) => {
  const r = await detectAccountStatus(id);
  return applyDetectResult(id, r) || { id, label: '', online: false, missing: true };
});
ipcMain.handle('prefs:get', () => prefs);ipcMain.handle('prefs:set', (e, patch) => {
  const p = patch || {};
  prefs = Object.assign(prefs, p);
  savePrefs();
  if (Object.prototype.hasOwnProperty.call(p, 'templatesEnabled')) broadcastTemplatesConfig();
  return prefs;
});

// 输入框模板库（全局共用）：设置页保存整份列表，页面按需拉取
ipcMain.handle('templates:get', () => templatesPayload());
ipcMain.handle('templates:set', (e, list) => {
  const saved = saveTemplates(list);
  log('模板库已保存: ' + saved.length + ' 条');
  broadcastTemplatesConfig();
  return { ok: true, templates: saved };
});
// 设置弹窗的命名格式下拉: 模板集中放在 download-name.js, 不两边各写一份
ipcMain.handle('download:formats', () => ({
  options: dlName.FORMAT_OPTIONS.map(o => ({ key: o.key, label: o.label, tpl: o.tpl })),
  placeholders: dlName.PLACEHOLDERS.slice(),
  defaultFormat: dlName.DEFAULT_FORMAT,
  defaultCustom: dlName.DEFAULT_CUSTOM
}));

ipcMain.handle('downloads:openFolder', () => {
  openDownloadFolder();
  return true;
});

// v4.2: 设置里的下载路径 —— 选目录 / 读当前值
ipcMain.handle('downloads:choose', async () => {
  try {
    const r = await dialog.showOpenDialog(mainWindow, {
      title: '选择下载保存位置',
      defaultPath: getDownloadDir(),
      buttonLabel: '选择此文件夹',
      properties: ['openDirectory', 'createDirectory']
    });
    if (r.canceled || !r.filePaths || !r.filePaths[0]) return { ok: false, canceled: true };
    return { ok: true, path: r.filePaths[0] };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('downloads:getDir', () => {
  const dir = getDownloadDir();
  const dl = systemDownloadsDir();
  return {
    dir: dir || '',
    ok: !!dir,
    isDefault: !String(prefs.downloadDir || '').trim(),
    // 设置窗口里"恢复默认"用的目标: 系统下载文件夹, 拿不到就退回程序目录
    defaultDir: dl || DOWNLOAD_DIR
  };
});

// v3.0.9: 按用户要求移除"支持作者/收款码"整套功能
// (独立窗口 + 悬停预览卡 + 相关 IPC 全部删除, 收款码图片也已清理)


// ============================================================
//  自动更新 (v3.0.15)
//  流程: 检查更新 -> 比较版本 -> 下载 zip -> 重启并就地覆盖 -> 启动新版本
//  设计取舍:
//    1. 不引第三方依赖(electron-updater 强依赖 electron-builder 的产物布局),
//       本项目是"解压即用"的便携版, 用 zip + PowerShell 就地替换最稳。
//    2. 替换时排除 userdata / downloads / node_modules, 账号登录态绝不丢。
//    3. 更新包两类都能吃:
//       a) 完整便携包(含 exe 或 resources/ 目录) -> 覆盖整个安装目录
//       b) 纯代码包(只有 js/html/ico) -> 只覆盖代码文件
//    4. 参数不拼命令行, 落成 _update/update.json 交给脚本读, 规避中文路径转义。
// ============================================================
const APP_VERSION = (() => {
  try { return String(require(path.join(APP_DIR, 'package.json')).version || '0.0.0'); }
  catch (e) { return '0.0.0'; }
})();
const APP_PACKAGE_NAME = (() => {
  try { return String(require(path.join(APP_DIR, 'package.json')).name || ''); }
  catch (e) { return ''; }
})();
// 不再手写版本字符串 —— 4.2.4 就是忘了改这行，把「开发版v4.2.4」带进了发布包。
// 现在靠 app.isPackaged 运行时判断：打包后显示 v4.2.4，源码里跑才显示「开发版v4.2.4」。
// 这样发版时只需要改 package.json 一处，也不会再需要打包脚本去删代码。
const APP_VERSION_LABEL = (app.isPackaged ? 'v' : '开发版v') + APP_VERSION;
const UPDATE_DIR = path.join(USER_DIR, '_update');
// 兜底更新源: 仓库的 Releases(latest)。未在设置里填自定义地址时用它。
const GH_REPO = 'jianbingdev/doubao-multi-open';
const GH_LATEST = 'https://api.github.com/repos/' + GH_REPO + '/releases/latest';

const updateState = { latest: null, zipFile: null, downloading: false, localPackage: null, localApplying: false };

// 就地替换脚本: 等主进程退出 -> 解压 -> robocopy 覆盖(跳过用户数据) -> 重启
// 只在 applyUpdate 里被写到 _update/apply-update.ps1 再由 powershell 执行。
// 注意: 全部用 ASCII, 避免任何编码问题; 参数从同目录 update.json 读取。
const UPDATE_SCRIPT = [
  '$ErrorActionPreference = "Stop"',
  '$here = Split-Path -Parent $PSCommandPath',
  // 第一件事写"脚本已启动"标记: 主程序靠它确认脚本真跑起来了, 否则不退出
  'try { Set-Content -LiteralPath (Join-Path $here "booted.txt") -Value ("boot " + (Get-Date).ToString("HH:mm:ss") + " pid=" + $PID) -Encoding UTF8 -Force } catch {}',
  // 兜底痕迹: 万一后面读配置就失败了, 也能看出脚本确实启动过
  'try { Add-Content -LiteralPath (Join-Path $here "early.log") -Value ("[" + (Get-Date).ToString("HH:mm:ss") + "] ps alive") -Encoding UTF8 } catch {}',
  '$cfg = Get-Content -LiteralPath (Join-Path $here "update.json") -Raw -Encoding UTF8 | ConvertFrom-Json',
  '$logFile = $cfg.logFile',
  'function Write-Log([string]$m) {',
  '  try {',
  '    $t = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss")',
  '    Add-Content -LiteralPath $logFile -Value ("[" + $t + "] " + $m) -Encoding UTF8',
  '  } catch {}',
  '}',
  'function Fail([string]$m) {',
  '  Write-Log ("FAILED: " + $m)',
  '  try {',
  '    Add-Type -AssemblyName System.Windows.Forms',
  '    $msg = "Update failed." + [Environment]::NewLine + [Environment]::NewLine + $m + [Environment]::NewLine + [Environment]::NewLine + "Please unzip the latest release manually."',
  '    [System.Windows.Forms.MessageBox]::Show($msg, "Doubao Multi-Open - Update", "OK", "Warning") | Out-Null',
  '  } catch {}',
  '  exit 1',
  '}',
  'Write-Log "=== update script started ==="',
  'Write-Log ("target=" + $cfg.target)',
  'Write-Log ("zip=" + $cfg.zip)',
  '$mode = "full"',
  'try { if ($cfg.mode) { $mode = [string]$cfg.mode } } catch {}',
  'Write-Log ("mode=" + $mode)',
  'try {',
  '  $p = Get-Process -Id $cfg.parentPid -ErrorAction SilentlyContinue',
  '  $n = 0',
  '  while ($p -and $n -lt 150) {',
  '    Start-Sleep -Milliseconds 400',
  '    $n++',
  '    $p = Get-Process -Id $cfg.parentPid -ErrorAction SilentlyContinue',
  '  }',
  '  Write-Log "app exited"',
  '} catch { Write-Log "wait app warning" }',
  'Start-Sleep -Milliseconds 900',
  'if (-not (Test-Path -LiteralPath $cfg.zip)) { Fail "zip not found" }',
  '$tmp = Join-Path $env:TEMP ("dbmo_update_" + [guid]::NewGuid().ToString("N"))',
  'try {',
  '  New-Item -ItemType Directory -Path $tmp -Force | Out-Null',
  '  Expand-Archive -LiteralPath $cfg.zip -DestinationPath $tmp -Force',
  '} catch { Fail ("extract failed: " + $_.Exception.Message) }',
  'Write-Log ("extracted to " + $tmp)',
  '$root = $tmp',
  '$top = @(Get-ChildItem -LiteralPath $tmp -Force)',
  '$hasExe = @($top | Where-Object { -not $_.PSIsContainer -and $_.Extension -eq ".exe" })',
  '$hasRes = @($top | Where-Object { $_.PSIsContainer -and $_.Name -eq "resources" })',
  'if ($hasExe.Count -eq 0 -and $hasRes.Count -eq 0 -and $top.Count -eq 1 -and $top[0].PSIsContainer) {',
  '  $root = $top[0].FullName',
  '  Write-Log ("nested folder: " + $root)',
  '}',
  '$skipDirs = @("userdata", "downloads", "profiles", "node_modules", "_update")',
  '$skipFiles = @("app-run.log", "update.log")',
  // 核心包: 目标目录是 resources\app, 不存在就先建出来
  'if ($mode -eq "core") {',
  '  try {',
  '    if (-not (Test-Path -LiteralPath $cfg.target)) { New-Item -ItemType Directory -Path $cfg.target -Force | Out-Null }',
  '  } catch { Fail ("create target failed: " + $_.Exception.Message) }',
  // 核心包内部保留了 resources\app 层级(为了兼容只会整目录覆盖的老客户端),
  // 这里要下钻到那一层再复制, 否则会变成 resources\app\resources\app
  '  $deep = Join-Path $root "resources"',
  '  $deep = Join-Path $deep "app"',
  '  if ((Test-Path -LiteralPath $deep) -and (Test-Path -LiteralPath (Join-Path $deep "package.json"))) {',
  '    $root = $deep',
  '    Write-Log "core: nested resources/app detected"',
  '  }',
  '}',
  'try {',
  '  $copyArgs = @($root, $cfg.target, "/E", "/IS", "/IT", "/R:2", "/W:1", "/NFL", "/NDL", "/NJH", "/NJS", "/NP")',
  '  $copyArgs += "/XD"',
  '  foreach ($d in $skipDirs) { $copyArgs += $d }',
  '  $copyArgs += "/XF"',
  '  foreach ($f in $skipFiles) { $copyArgs += $f }',
  '  & robocopy @copyArgs | Out-Null',
  '  $rc = $LASTEXITCODE',
  '  Write-Log ("robocopy exit=" + $rc)',
  '  if ($rc -ge 8) { Fail ("copy failed, robocopy exit " + $rc) }',
  '} catch { Fail ("copy failed: " + $_.Exception.Message) }',
  'try {',
  '  if (-not (Test-Path -LiteralPath $cfg.exe)) { Fail ("exe missing after update: " + $cfg.exe) }',
  // 关键：不能用 Start-Process 启动新程序。
  // Start-Process 起出来的进程在有些环境里会挂在当前 PowerShell 的控制台上，
  // 结果就是"关掉那个 PS 窗口 → 刚起来的程序跟着退出"（用户实测踩到过）。
  // cmd /c start 走的是 CREATE_NEW_CONSOLE + ShellExecute，新进程和 PS 完全没有父子/控制台关系，
  // 关 PS 窗口、甚至 PS 整个退掉，都不会影响新程序。
  '  $argLine = ""',
  '  try { if (-not [string]::IsNullOrWhiteSpace($cfg.launchArgs)) { $argLine = " " + $cfg.launchArgs } } catch {}',
  // PowerShell 的转义符是反引号，不是反斜杠。以前用 \" 拼双引号，
  // JS 求值后引号配对错乱，+ $cfg.exe + 落进字符串里，$cfg 被插值成对象字符串，
  // start 收到乱码 → 「Windows 找不到文件」→ 自动重启失败（2026-11-10 实测）。
  // 改成单引号字符串 + -f 格式化：单引号不插值、双引号是字面量，没有转义歧义。
  "  $launchCmd = 'start \"\" \"{0}\"{1}' -f $cfg.exe, $argLine",
  '  Write-Log ("launch: " + $launchCmd)',
  '  $p = Start-Process -FilePath "cmd.exe" -ArgumentList ("/c " + $launchCmd) -WindowStyle Hidden -PassThru',
  '  if ($p) { $null = $p.WaitForExit(3000) }',
  '  Write-Log "relaunched"',
  '} catch { Fail ("relaunch failed: " + $_.Exception.Message) }',
  'Start-Sleep -Seconds 2',
  'try { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue } catch {}',
  'try { Remove-Item -LiteralPath $cfg.zip -Force -ErrorAction SilentlyContinue } catch {}',
  'Write-Log "=== done ==="'
].join('\n');

const cmpVer = localUpdate.cmpVer;
function humanSize(n) {
  n = Number(n) || 0;
  if (n > 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
  if (n > 1024) return (n / 1024).toFixed(0) + ' KB';
  return n + ' B';
}

// GET 一个 JSON, 走 Electron net(继承系统代理), 15 秒超时
function netGetJSON(url) {
  return new Promise((resolve, reject) => {
    let req;
    try {
      req = net.request({ method: 'GET', url, redirect: 'follow' });
    } catch (e) { return reject(new Error('地址无效: ' + e.message)); }
    req.setHeader('User-Agent', 'doubao-multi-open/' + APP_VERSION);
    req.setHeader('Accept', 'application/vnd.github+json, application/json, text/plain, */*');
    req.setHeader('Cache-Control', 'no-cache');
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { req.abort(); } catch (e) {}
      reject(new Error('请求超时(15 秒)'));
    }, 15000);
    req.on('response', (res) => {
      if (res.statusCode >= 400) {
        clearTimeout(timer);
        done = true;
        res.on('data', () => {});
        const hint = res.statusCode === 404 ? '(地址不存在或该仓库还没有发布版本)' : '';
        return reject(new Error('HTTP ' + res.statusCode + hint));
      }
      let buf = '';
      res.on('data', (c) => { buf += c.toString('utf-8'); });
      res.on('end', () => {
        clearTimeout(timer);
        if (done) return;
        done = true;
        try { resolve(JSON.parse(buf)); }
        catch (e) { reject(new Error('更新源返回的不是有效 JSON')); }
      });
    });
    req.on('error', (e) => {
      clearTimeout(timer);
      if (done) return;
      done = true;
      reject(new Error(e.message || '网络请求失败'));
    });
    req.end();
  });
}

// 兼容两种清单: GitHub Releases API  /  自建 version.json
// v4.1: 一个 Release 里可能同时挂了两个 zip ——
//   *-core.zip              只有 js/html/ico/package.json, 约 200~300 KB, 用来增量更新
//   *-windows-portable.zip  带 Electron 运行时的完整包, 约 140 MB, 只给首次安装/救急用
// 有核心包就优先下核心包, 这样日常升级只花几百 KB、几秒钟。
function normalizeManifest(d, baseUrl) {
  if (!d || typeof d !== 'object') return null;
  if (d.tag_name || Array.isArray(d.assets)) {
    const assets = Array.isArray(d.assets) ? d.assets : [];
    const zips = assets.filter(a => /\.zip$/i.test(a.name || '') && a.browser_download_url);
    const coreZip = zips.find(a => /-core\.zip$/i.test(a.name));
    const pick = coreZip || zips[0] || assets[0];
    if (!pick || !pick.browser_download_url) return null;
    return {
      version: String(d.tag_name || d.name || '').replace(/^v/i, ''),
      notes: String(d.body || ''),
      url: pick.browser_download_url,
      size: Number(pick.size) || 0,
      sha256: '',
      source: 'github',
      kind: coreZip ? 'core' : 'full'
    };
  }
  const ver = d.version || d.latest || d.tag || d.tag_name;
  // 自建清单: core 可以是字符串地址, 也可以是 {url,size,sha256}
  const coreRaw = d.core || d.coreUrl || d.delta;
  const coreObj = (coreRaw && typeof coreRaw === 'object') ? coreRaw : null;
  const coreUrl = coreObj ? (coreObj.url || coreObj.download) : (typeof coreRaw === 'string' ? coreRaw : '');
  const fullUrl = d.url || d.download || d.downloadUrl ||
    (Array.isArray(d.assets) && d.assets[0] && (d.assets[0].url || d.assets[0].browser_download_url));
  const url = coreUrl || fullUrl;
  if (!ver || !url) return null;
  const notes = Array.isArray(d.notes) ? d.notes.join('\n') : (d.notes || d.changelog || d.body || '');
  return {
    version: String(ver).replace(/^v/i, ''),
    notes: String(notes || ''),
    url: absUrl(url, baseUrl),
    size: Number(coreObj ? coreObj.size : d.size) || 0,
    sha256: String((coreObj && coreObj.sha256) || d.sha256 || '').toLowerCase(),
    source: 'custom',
    kind: coreUrl ? 'core' : 'full'
  };
}

// 用户输入归一化: 只写域名(example.com)也补上 https://
function normalizeSourceInput(v) {
  let s = String(v || '').trim();
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  return s;
}

// 只填站点/目录也能用: https://example.com  →  https://example.com/latest.json
// 已经是具体文件(.json/.txt)或带 ?query 的地址, 原样使用
function manifestUrlFrom(src) {
  const s = String(src || '').trim();
  if (!s) return '';
  if (/\.(json|txt)$/i.test(s)) return s;
  if (s.includes('?')) return s;
  return s.replace(/\/+$/, '') + '/latest.json';
}

// 清单里的下载地址允许写相对文件名(推荐: doubao-multi-open-v4.2-core.zip), 按清单地址补成绝对地址
function absUrl(u, base) {
  const s = String(u || '').trim();
  if (!s) return '';
  if (/^(https?:)?\/\//i.test(s)) return s;
  if (!base) return s;
  try { return new URL(s, base).toString(); } catch (e) { return s; }
}

// 返回要尝试的清单地址(按优先级): 目录形式先试 /latest.json, 再退回用户原样地址
function updateSourceUrls() {
  const custom = normalizeSourceInput(prefs.updateUrl);
  if (!custom) return [GH_LATEST];
  const p = manifestUrlFrom(custom);
  return (p && p !== custom) ? [p, custom.replace(/\/+$/, '')] : [custom];
}

// 作废已下载的更新包(远端版本变了 / 已是最新 / 重新下载前)
function clearCachedPackage() {
  try { fs.rmSync(path.join(UPDATE_DIR, 'package.zip'), { force: true }); } catch (e) {}
  try { fs.rmSync(path.join(UPDATE_DIR, 'manifest.json'), { force: true }); } catch (e) {}
}

async function checkForUpdate() {
  // 更新包正在下载时不要重复检查: 下面的"作废旧包"会把正在写入的 package.zip 删掉
  if (updateState.downloading) {
    log('检查更新: 跳过(更新包正在下载)');
    return { ok: true, current: APP_VERSION, downloading: true };
  }
  const urls = updateSourceUrls();
  const cachedVer = (updateState.latest && updateState.zipFile) ? updateState.latest.version : null;
  log('检查更新: ' + urls[0] + (urls.length > 1 ? '(备用 ' + urls[1] + ')' : ''));
  let raw = null, src = urls[0], lastErr = null;
  for (const u of urls) {
    try {
      raw = await netGetJSON(u);
      src = u;
      break;
    } catch (e) {
      lastErr = e;
      log('  清单获取失败 ' + u + ' → ' + e.message);
    }
  }
  if (!raw) {
    return { ok: false, current: APP_VERSION, error: (lastErr && lastErr.message) || '网络请求失败', source: src };
  }
  const m = normalizeManifest(raw, src);
  if (!m || !m.url) {
    return { ok: false, current: APP_VERSION, error: '更新源内容无法识别(缺少 version / 下载地址)', source: src };
  }
  const hasNew = cmpVer(m.version, APP_VERSION) > 0;
  updateState.latest = hasNew ? m : null;
  if (!hasNew) {
    updateState.zipFile = null;
    clearCachedPackage();
  } else if (cachedVer !== m.version) {
    // 远端版本变了, 上次下的包作废
    updateState.zipFile = null;
    clearCachedPackage();
  }
  log('版本比较: 当前 ' + APP_VERSION + ' / 远程 ' + m.version + ' => ' + (hasNew ? '有新版本(' + (m.kind === 'core' ? '核心包' : '完整包') + ')' : '已是最新'));
  return {
    ok: true,
    current: APP_VERSION,
    latest: m.version,
    hasNew,
    cached: !!(hasNew && updateState.zipFile),
    notes: m.notes,
    size: m.size,
    sizeText: humanSize(m.size),
    source: m.source,
    kind: m.kind || 'full',
    url: m.url
  };
}

// 下载到 userdata/_update/package.zip, 期间推送进度
function downloadUpdate() {
  const m = updateState.latest;
  if (!m) return Promise.reject(new Error('没有可用的更新, 请先检查更新'));
  if (updateState.downloading) return Promise.reject(new Error('正在下载中'));

  fs.mkdirSync(UPDATE_DIR, { recursive: true });
  const file = path.join(UPDATE_DIR, 'package.zip');
  clearCachedPackage();

  updateState.downloading = true;
  log('开始下载更新: ' + m.url);

  return new Promise((resolve, reject) => {
    const STALL_MS = 30000;   // 连不上 / 卡流超过 30 秒就判失败，别让 downloading 永远挂着
    let req;
    try {
      req = net.request({ method: 'GET', url: m.url, redirect: 'follow' });
    } catch (e) {
      updateState.downloading = false;
      return reject(new Error('下载地址无效: ' + e.message));
    }
    req.setHeader('User-Agent', 'doubao-multi-open/' + APP_VERSION);
    let settled = false;
    let lastDataAt = Date.now();
    let watchdog = null;
    let ws = null;   // 写入流提到外层: 失败时要能关掉, 否则 Windows 上句柄不释放,
                     // 紧接着的 clearCachedPackage() 会删不掉半截的 package.zip
    const fail = (err) => {
      if (settled) return;
      settled = true;
      updateState.downloading = false;
      if (watchdog) { clearInterval(watchdog); watchdog = null; }
      try { req.abort(); } catch (e) {}
      if (ws) { try { ws.destroy(); } catch (e) {} }
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    watchdog = setInterval(() => {
      if (!settled && Date.now() - lastDataAt > STALL_MS) {
        fail(new Error('下载停滞超过 30 秒，请检查网络后重试'));
      }
    }, 5000);

    req.on('response', (res) => {
      if (res.statusCode >= 400) {
        res.on('data', () => {});
        return fail(new Error('下载失败 HTTP ' + res.statusCode));
      }
      const total = parseInt(res.headers['content-length'], 10) || m.size || 0;
      let got = 0, lastPush = 0;
      ws = fs.createWriteStream(file);   // 赋给外层的 ws, 供 fail() 关闭

      res.on('data', (chunk) => {
        got += chunk.length;
        lastDataAt = Date.now();
        const now = Date.now();
        if (now - lastPush > 120) {
          lastPush = now;
          pushToRenderer('update:progress', {
            phase: 'download', got, total,
            percent: total ? Math.min(100, Math.round(got / total * 100)) : 0,
            gotText: humanSize(got), totalText: humanSize(total)
          });
        }
      });
      res.on('error', (e) => fail(e));
      res.pipe(ws);

      ws.on('error', (e) => fail(new Error('写入文件失败: ' + e.message)));
      ws.on('finish', () => {
        if (settled) return;
        if (total && got !== total) return fail(new Error('下载不完整(' + got + '/' + total + ' 字节), 请重试'));
        // 可选完整性校验
        if (m.sha256) {
          try {
            const h = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
            if (h !== m.sha256) return fail(new Error('文件校验失败(SHA256 不匹配), 已中止'));
          } catch (e) { return fail(new Error('校验失败: ' + e.message)); }
        }
        settled = true;
        updateState.downloading = false;
        if (watchdog) { clearInterval(watchdog); watchdog = null; }
        updateState.zipFile = file;
        try {
          fs.writeFileSync(path.join(UPDATE_DIR, 'manifest.json'),
            JSON.stringify({ version: m.version, notes: m.notes, url: m.url, size: got }, null, 2), 'utf-8');
        } catch (e) {}
        log('更新包下载完成: ' + file + ' (' + humanSize(got) + ')');
        pushToRenderer('update:progress', { phase: 'done', got, total, percent: 100, gotText: humanSize(got), totalText: humanSize(total) });
        resolve({ file, size: got, sizeText: humanSize(got) });
      });
    });
    req.on('error', (e) => fail(new Error(e.message || '下载中断')));
    req.end();
  });
}

// 启动更新脚本。
// v3.0.17 修复: 原来直接 spawn('powershell.exe', ...) 在本机会静默失败——
// 进程能拿到 pid、不报错, 但脚本一行都没执行(连日志都不写), 于是既没更新也没重启。
// 实测改用 cmd 的 start 才能真正拉起独立进程。
function launchUpdateScript(scriptPath) {
  // 这个启动方式试过 6 种组合，结论记一下：
  //
  //   cmd /c start /min ...    能跑，但 start 会给 PS 新开一个控制台，
  //                            windowsHide 管不到它 → 每次更新留一个最小化窗口（原来的 bug）
  //   spawn 裸调 + detached     起不来（powershell.exe 是控制台程序，脱离控制台就失败）
  //   spawn + -WindowStyle Hidden  同上，起不来
  //   spawn 不 detached         能跑，但父进程(app.quit())一退 PS 就被带走，
  //                            解压到一半停了 —— 这更不能要
  //   cmd /c start /b ...       ✅ 用这个
  //
  // /b 和 /min 的关键区别：/b 不新开窗口，PS 共用 cmd 的控制台，
  // 而 cmd 的窗口被 windowsHide 藏掉了 → PS 完全不可见，
  // 同时 start 把它挂在独立进程上，Electron 退出后照样跑完。
  const child = spawn('cmd.exe',
    ['/c', 'start', '/b', '', 'powershell.exe',
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
    { stdio: 'ignore', windowsHide: true });
  let launchErr = null;
  child.on('error', (e) => { launchErr = e; });
  child.unref();
  return { pid: child.pid, getError: () => launchErr };
}

// 轮询等待某个文件出现
function waitForFile(file, timeoutMs) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const tick = () => {
      if (fs.existsSync(file)) return resolve(true);
      if (Date.now() - t0 > timeoutMs) return resolve(false);
      setTimeout(tick, 200);
    };
    tick();
  });
}

// 手动更新包：只读检查（不阻塞主进程, 大包解压可能要几秒）
function runPowerShellScript(scriptPath, timeoutMs) {
  return new Promise((resolve) => {
    let child = null;
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => {
      try { if (child) child.kill(); } catch (e) {}
      finish({ ok: false, error: '检查更新包超时' });
    }, timeoutMs);
    try {
      child = spawn('powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
        { stdio: 'ignore', windowsHide: true });
    } catch (e) {
      return finish({ ok: false, error: e.message });
    }
    child.on('error', (e) => finish({ ok: false, error: e.message || '无法启动 PowerShell' }));
    child.on('close', () => finish({ ok: true }));
  });
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const st = fs.createReadStream(file);
    st.on('data', (c) => h.update(c));
    st.on('end', () => resolve(h.digest('hex')));
    st.on('error', reject);
  });
}

async function inspectLocalPackage(file) {
  fs.mkdirSync(UPDATE_DIR, { recursive: true });
  const cfgPath = path.join(UPDATE_DIR, 'inspect.json');
  const scriptPath = path.join(UPDATE_DIR, 'inspect-package.ps1');
  const resultPath = path.join(UPDATE_DIR, 'inspect-result.json');
  try {
    fs.writeFileSync(cfgPath, JSON.stringify({ zip: file }), 'utf-8');
    fs.writeFileSync(scriptPath, '\uFEFF' + localUpdate.INSPECT_SCRIPT, 'utf-8');
    try { fs.rmSync(resultPath, { force: true }); } catch (e) {}
    const run = await runPowerShellScript(scriptPath, 120000);
    if (!fs.existsSync(resultPath)) {
      return { ok: false, error: run.error || '检查更新包失败(脚本没有返回结果)' };
    }
    let d = null;
    try {
      // Windows PowerShell 5.1 的 UTF8 会带 BOM，JSON.parse 直接吃会报错。
      const raw = fs.readFileSync(resultPath, 'utf-8').replace(/^\uFEFF/, '');
      d = JSON.parse(raw);
    } catch (e) {}
    return d || { ok: false, error: '检查结果无法识别' };
  } finally {
    for (const p of [cfgPath, scriptPath, resultPath]) {
      try { fs.rmSync(p, { force: true }); } catch (e) {}
    }
  }
}

async function pickLocalPackage() {
  if (updateState.downloading) return { ok: false, error: '更新包正在下载，稍后再试' };
  if (updateState.localApplying) return { ok: false, error: '本地更新正在启动，请稍候' };
  const parent = (mainWindow && !mainWindow.isDestroyed()) ? mainWindow : null;
  const opt = {
    title: '选择本地更新包',
    properties: ['openFile'],
    filters: [{ name: 'ZIP 压缩包', extensions: ['zip'] }]
  };
  const picked = parent ? await dialog.showOpenDialog(parent, opt) : await dialog.showOpenDialog(opt);
  if (picked.canceled || !picked.filePaths || !picked.filePaths[0]) {
    return { ok: false, canceled: true };
  }
  const file = picked.filePaths[0];
  let info;
  try {
    info = await inspectLocalPackage(file);
  } catch (e) {
    return { ok: false, error: '检查更新包失败: ' + (e.message || e) };
  }
  if (!info || !info.ok) return { ok: false, error: (info && info.error) || '不是有效的更新包' };
  if (APP_PACKAGE_NAME && info.name && info.name !== APP_PACKAGE_NAME) {
    return { ok: false, error: '这不是本程序的更新包（包名 ' + info.name + '）' };
  }
  let size = 0, sha256 = '';
  try { size = fs.statSync(file).size; } catch (e) {}
  try { sha256 = await sha256File(file); } catch (e) {
    return { ok: false, error: '读取更新包失败: ' + (e.message || e) };
  }
  const rel = localUpdate.classifyLocalUpdate(APP_VERSION, info.version);
  const kind = info.kind === 'full' ? 'full' : 'core';
  updateState.localPackage = {
    file, version: String(info.version), name: info.name || '',
    kind, size, sha256, relation: rel.relation
  };
  log('本地更新包已选择: v' + info.version + ' (' + kind + ', ' + humanSize(size) + ') ' + file);
  return {
    ok: true, file, fileName: path.basename(file),
    version: String(info.version), kind, size,
    sizeText: humanSize(size), sha256,
    relation: rel.relation, needsDowngradeConfirm: rel.needsDowngradeConfirm,
    current: APP_VERSION
  };
}

async function applyLocalUpdate(opts) {
  const p = updateState.localPackage;
  if (!p) throw new Error('请先选择本地更新包');
  if (updateState.downloading) throw new Error('更新包正在下载，稍后再试');
  if (updateState.localApplying) throw new Error('本地更新正在启动，请稍候');
  // 开发目录就是源码目录, 本地包会直接覆盖它; 只允许在便携版/安装版里用。
  if (!app.isPackaged) throw new Error('开发版不支持安装本地更新包，请在便携版测试');
  if (!fs.existsSync(p.file)) {
    updateState.localPackage = null;
    throw new Error('本地更新包已被移动或删除，请重新选择');
  }
  // 选包时展示过 SHA；安装前再算一次，避免文件在这期间被替换。
  let nowSha = '';
  try { nowSha = await sha256File(p.file); }
  catch (e) { throw new Error('读取更新包失败: ' + (e.message || e)); }
  if (p.sha256 && nowSha !== p.sha256) {
    updateState.localPackage = null;
    throw new Error('更新包内容已变化，请重新选择');
  }
  const allowDowngrade = !!(opts && opts.allowDowngrade);
  if (p.relation === 'older' && !allowDowngrade) {
    throw new Error('本地包版本低于当前版本，需要先勾选“允许降级安装”');
  }

  const exe = app.getPath('exe');
  const installDir = path.dirname(exe);
  const appResDir = path.join(installDir, 'resources', 'app');
  if (!fs.existsSync(appResDir)) {
    throw new Error('找不到 resources\\app，当前安装结构不支持本地更新');
  }

  fs.mkdirSync(UPDATE_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(UPDATE_DIR, 'backup', 'app-' + APP_VERSION + '-' + stamp);
  const scriptPath = path.join(UPDATE_DIR, 'apply-local.ps1');
  const cfgPath = path.join(UPDATE_DIR, 'local-update.json');
  const bootFlag = path.join(UPDATE_DIR, 'local-booted.txt');
  const cfg = {
    parentPid: process.pid,
    zip: p.file,
    mode: p.kind,
    targetApp: appResDir,
    installRoot: installDir,
    exe,
    launchArgs: '',
    version: p.version,
    fromVersion: APP_VERSION,
    backupDir,
    logFile: path.join(DATA_DIR, 'update.log')
  };
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf-8');
  fs.writeFileSync(scriptPath, '\uFEFF' + localUpdate.APPLY_SCRIPT, 'utf-8');
  try { fs.rmSync(bootFlag, { force: true }); } catch (e) {}

  updateState.localApplying = true;
  log('启动本地更新脚本: v' + APP_VERSION + ' → v' + p.version + ' mode=' + p.kind + ' backup=' + backupDir);
  const launcher = launchUpdateScript(scriptPath);
  const booted = await waitForFile(bootFlag, 10000);
  if (!booted) {
    updateState.localApplying = false;
    const e = launcher.getError();
    log('本地更新脚本未能启动' + (e ? ': ' + e.message : ' (10 秒内无响应)'));
    return {
      ok: false,
      error: e
        ? ('无法启动更新程序: ' + e.message)
        : '更新程序 10 秒内没有响应(可能被安全软件或系统策略拦截了 PowerShell)。软件未退出, 可稍后重试。'
    };
  }

  log('本地更新脚本已启动(local-booted), 准备退出主进程');
  setTimeout(() => {
    forceQuitting.value = true;
    app.quit();
  }, 500);
  return { ok: true, backupDir, version: p.version };
}

// 生成更新脚本并脱离父进程启动, 确认脚本真的起来后才退出应用
async function applyUpdate() {
  const zip = updateState.zipFile;
  if (!zip || !fs.existsSync(zip)) throw new Error('更新包不存在, 请重新下载');

  const packaged = app.isPackaged;
  const kind = (updateState.latest && updateState.latest.kind) || 'full';
  const exe = packaged ? app.getPath('exe') : process.execPath;
  const launchArgs = packaged ? '' : APP_DIR;
  const installDir = packaged ? path.dirname(exe) : APP_DIR;
  const appResDir = packaged ? path.join(installDir, 'resources', 'app') : APP_DIR;

  // 核心包: 只把程序文件覆盖进 resources\app, 不动 exe / dll / electron 运行时,
  //         也不会碰到同目录的 userdata —— 下载几百 KB, 一两秒装完。
  // 完整包: 维持原样, 覆盖整个安装目录(跳过用户数据)。
  let mode = (kind === 'core') ? 'core' : 'full';
  if (mode === 'core' && !fs.existsSync(appResDir)) {
    log('找不到 ' + appResDir + ', 改用完整包模式');
    mode = 'full';
  }
  const target = (mode === 'core') ? appResDir : installDir;

  fs.mkdirSync(UPDATE_DIR, { recursive: true });
  const scriptPath = path.join(UPDATE_DIR, 'apply-update.ps1');
  const cfgPath = path.join(UPDATE_DIR, 'update.json');
  const bootFlag = path.join(UPDATE_DIR, 'booted.txt');

  const cfg = {
    parentPid: process.pid,
    zip,
    mode,
    target,
    exe,
    launchArgs,
    // 日志写到安装目录根, 而不是 _update 里 —— 后者下次启动会被清掉
    logFile: path.join(DATA_DIR, 'update.log')
  };
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf-8');
  // BOM 必须写: Windows PowerShell 5.1 读无 BOM 的 UTF-8 .ps1 会按 ANSI 解码,
  // 一旦脚本里出现非 ASCII 字符就会解析失败(本项目路径全是中文)。
  fs.writeFileSync(scriptPath, '\uFEFF' + UPDATE_SCRIPT, 'utf-8');

  try { fs.rmSync(bootFlag, { force: true }); } catch (e) {}
  try { fs.rmSync(path.join(UPDATE_DIR, 'early.log'), { force: true }); } catch (e) {}

  log('启动更新脚本: mode=' + mode + ' target=' + target + ' exe=' + exe);
  const launcher = launchUpdateScript(scriptPath);
  log('启动器 pid=' + launcher.pid + ', 等待脚本确认...');

  const booted = await waitForFile(bootFlag, 10000);
  if (!booted) {
    const e = launcher.getError();
    log('更新脚本未能启动' + (e ? ': ' + e.message : ' (10 秒内无响应)'));
    return {
      ok: false,
      error: e
        ? ('无法启动更新程序: ' + e.message)
        : '更新程序 10 秒内没有响应(可能被安全软件或系统策略拦截了 PowerShell)。软件未退出, 可稍后重试。'
    };
  }

  log('更新脚本已启动(booted), 准备退出主进程');
  // 先让返回值传回界面, 再退出
  setTimeout(() => {
    forceQuitting.value = true;
    app.quit();
  }, 500);
  return { ok: true, target, exe };
}

// 启动时清掉上次更新留下的脚本, 但保留已下载好的 zip
// (用户可能下载完先没重启, 下次打开直接点"重启并更新"即可, 不用重下)
// 清理上次更新遗留的 PowerShell 窗口。
// 旧版本（4.2.3 及以前）的更新脚本用 cmd /c start /min 启动，
// 脚本跑完后那个最小化窗口不会自己关，会一直挂在桌面上。
// 只杀命令行里带 apply-update 的进程 —— 用户自己开的 PowerShell 绝不动。
function cleanupStaleUpdateShell() {
  try {
    const cmd = [
      "Get-CimInstance Win32_Process -Filter \"Name='powershell.exe'\"",
      // 匹配要精确：只认真正的脚本文件名 apply-update.ps1。
      // 原来写 '*apply-update*' 太宽，实测会误命中命令行里碰巧含这个词的进程
      // （比如某个工具在检查文件路径时把 apply-update.ps1 带进了命令行）。
      "| Where-Object { $_.CommandLine -like '*apply-update.ps1*' }",
      "| ForEach-Object { $p = $_.ProcessId; try { Stop-Process -Id $p -Force -ErrorAction Stop; Write-Output $p } catch {} }"
    ].join(' ');
    const r = spawnSync('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', cmd],
      { windowsHide: true, timeout: 8000, encoding: 'utf8' });
    const killed = String((r && r.stdout) || '').trim();
    if (killed) {
      log('清理更新残留窗口: pid ' + killed.replace(/\s+/g, ', '));
    } else {
      log('没有更新残留窗口');
    }
  } catch (e) {
    log('清理更新残留失败: ' + e.message);
  }
}

function cleanupUpdateDir() {
  try {
    if (!fs.existsSync(UPDATE_DIR)) return;
    for (const f of fs.readdirSync(UPDATE_DIR)) {
      // backup 里是本地更新前的旧程序目录，出问题时要靠它回滚，不能清。
      if (f === 'package.zip' || f === 'manifest.json' || f === 'backup') continue;
      try { fs.rmSync(path.join(UPDATE_DIR, f), { recursive: true, force: true }); } catch (e) {}
    }
  } catch (e) { log('清理更新缓存失败: ' + e.message); }
}

// 恢复上次已下载的更新包, 让界面直接显示"可重启更新"
function restoreUpdateState() {
  try {
    const mf = path.join(UPDATE_DIR, 'manifest.json');
    const zip = path.join(UPDATE_DIR, 'package.zip');
    if (!fs.existsSync(mf)) return;
    if (!fs.existsSync(zip)) {
      // 只剩清单没有包, 视为作废
      try { fs.rmSync(mf, { force: true }); } catch (e) {}
      return;
    }
    const d = JSON.parse(fs.readFileSync(mf, 'utf-8'));
    if (!d || !d.version || cmpVer(d.version, APP_VERSION) <= 0) return;
    updateState.latest = {
      version: String(d.version),
      notes: String(d.notes || ''),
      url: String(d.url || ''),
      size: fs.statSync(zip).size,
      sha256: '',
      source: 'cached'
    };
    updateState.zipFile = zip;
    log('发现已下载的更新包: v' + d.version + ', 可直接重启更新');
  } catch (e) { log('恢复更新缓存失败: ' + e.message); }
}

ipcMain.handle('app:info', () => ({
  version: APP_VERSION,
  versionLabel: APP_VERSION_LABEL,
  packaged: app.isPackaged,
  dataDir: USER_DIR,
  updateUrl: prefs.updateUrl || ''
}));
ipcMain.handle('update:check', () => checkForUpdate());
ipcMain.handle('update:download', () => downloadUpdate());
ipcMain.handle('update:apply', () => applyUpdate());
ipcMain.handle('update:pickLocal', () => pickLocalPackage());
ipcMain.handle('update:applyLocal', (e, opts) => applyLocalUpdate(opts));
ipcMain.handle('update:clearLocal', () => {
  if (updateState.localApplying) return { ok: false, error: '本地更新正在启动' };
  updateState.localPackage = null;
  return { ok: true };
});
ipcMain.handle('update:setSource', (e, url) => {
  prefs.updateUrl = normalizeSourceInput(url);
  savePrefs();
  const eff = updateSourceUrls()[0];
  log('更新源改为: ' + (prefs.updateUrl || '(默认 GitHub Releases)') +
      (eff && eff !== prefs.updateUrl ? ' → 实际请求 ' + eff : ''));
  return { ok: true, updateUrl: prefs.updateUrl, effectiveUrl: eff };
});
// 界面弹窗开/关时调用: 弹窗期间隐藏账号视图, 否则原生视图会盖住 DOM 弹窗
ipcMain.handle('ui:modal', (e, open, uiModalId) => {
  setUiModal(uiModalId, !!open);
  applyViewVisibility();
  return { ok: true, open: isUiModalOpen() };
});


// ---------- 单实例 ----------
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => ShowMain());
}

// ---------- 启动流程 ----------
app.whenReady().then(() => {
  log('app ready, userData=' + app.getPath('userData'));
  cleanupUpdateDir();
  cleanupStaleUpdateShell();
  restoreUpdateState();
  sweepPendingCleanups();
  pruneClipBatches();
  buildAppMenu();
  buildTray();
  createMainWindow();
  startKeepAlive();
  startGenWatcher();
  startPageAutoRefresh();
  setTimeout(bootWarmup, 800);
  setInterval(rebuildTrayMenu, 15000);

  // 调试钩子: 设环境变量 DOUBAO_TEST_NODIR=1 启动时, 3 秒后模拟"三处都不可写",
  // 用来验证设置窗口的红字提示和自动弹出。正常启动不会触发。
  if (process.env.DOUBAO_TEST_NODIR === '1') {
    setTimeout(() => {
      log('[调试] 模拟 download:noDir');
      pushToRenderer('download:noDir');
    }, 3000);
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
  });
}).catch((e) => log('whenReady 失败: ' + e.message));

// 启动预热: 恢复上次激活账号; 其余已登录账号后台建视图(全部在线+触发昵称识别)
function bootWarmup() {
  const accounts = loadAccounts();
  if (!accounts.length) return;
  let target = accounts.find(a => a.id === prefs.lastActiveId && !a.pending);
  if (!target) target = accounts.find(a => !a.pending);
  if (!target) target = accounts[0];
  try { setActiveAccount(target.id); } catch (e) { log('warmup 激活失败: ' + e.message); }

  const others = accounts.filter(a => a.id !== target.id && !a.pending);
  others.forEach((acc, i) => {
    setTimeout(() => {
      if (!viewPool.has(acc.id)) {
        viewPool.set(acc.id, createViewForAccount(acc));
        log('后台预热视图: ' + acc.label);
      }
    }, 1200 + i * 800);
  });
}

app.on('window-all-closed', () => {
  log('所有窗口关闭, 退出');
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  log(forceQuitting.value ? '正常退出流程' : '收到退出请求(来源未标记)');
});

// 子进程(GPU/渲染器等)异常退出追踪
app.on('child-process-gone', (e, details) => {
  log('child-process-gone: type=' + details.type + ' reason=' + details.reason + ' exitCode=' + details.exitCode);
});

process.on('uncaughtException', (err) => log('uncaughtException: ' + err.message + '\n' + (err.stack || '')));
process.on('unhandledRejection', (err) => log('unhandledRejection: ' + String(err)));
