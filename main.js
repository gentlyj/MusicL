const { app, BrowserWindow, dialog, ipcMain, globalShortcut, screen, powerMonitor} = require('electron');
const path = require('path');
const fs = require('fs-extra');
const { pathToFileURL } = require('url');
const mm = require('music-metadata');
const { powerSaveBlocker } = require('electron');
let psbId = null;

let mainWin = null;
let overlayWin = null;
let splashWin  = null;
let lastPlayMode = 'list';   // 主窗口上报的播放模式，悬浮窗加载完补发一次
let lastPlaying = false;     // 主窗口上报的播放状态，悬浮窗加载完补发一次
let overlayHoverInside = false; // 鼠标是否在悬浮窗范围内（悬浮窗重载后补发）

// ----- 歌词繁体转简体 -----
// 扫描专辑时对整段歌词文本做一次转换（读取即转换，不修改用户的 .lrc 文件），
// 这样渲染进程拿到的已经是简体，不必在 120ms 的歌词同步定时器里逐行实时转换。
let t2sConverter = null;
function toSimplified(text) {
  if (!text) return text;
  try {
    if (!t2sConverter) {
      const OpenCC = require('opencc-js/t2cn');
      t2sConverter = OpenCC.Converter({ from: 'tw', to: 'cn' });
    }
    return t2sConverter(text);
  } catch (e) {
    console.warn('繁简转换失败，使用原文', e?.message);
    return text;
  }
}

// ----- 简单首选项：保存在 userData/settings.json -----
function settingsPath() {
  return path.join(app.getPath('userData'), 'settings.json');
}
async function readSettings() {
  try { return await fs.readJSON(settingsPath()); } catch { return {}; }
}
async function writeSettings(patch) {
  const cur = await readSettings();
  const next = { ...cur, ...patch };
  await fs.outputJSON(settingsPath(), next, { spaces: 2 });
  return next;
}


function createMain() {
  mainWin = new BrowserWindow({
    width: 1100,
    height: 720,
    show: false,
    icon: path.join(__dirname, 'res', 'icon_v2.ico'),
    // 深色标题栏：隐藏系统白色标题栏，右上角保留窗口控制按钮（颜色与顶栏一致）
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#10141c',
      symbolColor: '#c9d1e3',
      height: 40
    },
    backgroundColor: '#10141c',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false
    }
  });
  mainWin.loadFile(path.join(__dirname, 'src', 'index.html'));
  // 去掉原生菜单栏（File / Edit / View ...），界面更干净
  mainWin.setMenu(null);
//   mainWin.webContents.openDevTools({ mode: 'detach' });

  // 强制整窗重绘：部分显卡/驱动在窗口首次显示或从后台恢复时只绘制局部（出现黑块）
  const forceRepaint = () => {
    if (!mainWin || mainWin.isDestroyed()) return;
    try { mainWin.webContents.invalidate(); } catch {}
  };

  // 主窗就绪后显示，并关闭闪屏（加超时兜底：个别情况下 ready-to-show 不触发会导致窗口一直不出现）
  const showMainWindow = () => {
    if (!mainWin || mainWin.isDestroyed()) return;
    if (splashWin && !splashWin.isDestroyed()) splashWin.close();
    splashWin = null;
    if (!mainWin.isVisible()) {
      mainWin.show();
      // 显示后等合成完成再补一次重绘，避免只画出局部内容
      setTimeout(forceRepaint, 120);
    }
  };
  mainWin.once('ready-to-show', showMainWindow);
  setTimeout(showMainWindow, 4000);

  mainWin.on('restore', forceRepaint);
  mainWin.on('focus', () => setTimeout(forceRepaint, 80));
  mainWin.on('resize', () => setTimeout(forceRepaint, 80));

  mainWin.webContents.on('render-process-gone', (_e, details) => {
    console.error('[main] 渲染进程异常退出:', details && details.reason);
  });

  // 关主窗时，把悬浮窗也销毁（避免留后台）
  mainWin.on('closed', () => {
    if (overlayWin && !overlayWin.isDestroyed()) {
      try { overlayWin.destroy(); } catch {}
    }
    overlayWin = null;
    mainWin = null;
  });
}

function createSplash() {
  const { screen, BrowserWindow } = require('electron');
  const primary = screen.getPrimaryDisplay();
  splashWin = new BrowserWindow({
    width: 520,
    height: 220,
    x: Math.round(primary.workArea.x + (primary.workArea.width - 520) / 2),
    y: Math.round(primary.workArea.y + (primary.workArea.height - 220) / 2),
    frame: false,
    transparent: true,
    resizable: false,
    movable: true,
    alwaysOnTop: true,             // 让它在最上层，主窗 ready 后我们会关闭它
    skipTaskbar: true,
    show: false,
    webPreferences: { sandbox: true }  // 闪屏不用 Node 能力，越轻越好
  });
  splashWin.loadFile(path.join(__dirname, 'src', 'splash.html'));
  // 用 showInactive 显示，避免启动阶段向系统抢前台（被拒绝时 Windows 会闪烁任务栏按钮）
  splashWin.once('ready-to-show', () => {
    if (splashWin && !splashWin.isDestroyed()) splashWin.showInactive();
  });
}

function createOverlay() {

  const primary = screen.getPrimaryDisplay();
  const W = 900, H = 190, M = 10; // 宽、高、底部边距（三行歌词需要更高）
  overlayWin = new BrowserWindow({
    width: W,
    height: H,
    x: Math.round(primary.workArea.x + (primary.workArea.width - W) / 2),
    y: primary.workArea.y + primary.workArea.height - H - M, // 底边缘居中
    // parent: mainWin,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: true,
    focusable: false,
    hasShadow: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false
    }
  });
  // 带时间戳加载，避免 Chromium 复用旧的页面缓存导致布局不更新
  overlayWin.loadFile(path.join(__dirname, 'src', 'overlay.html'), { query: { v: String(Date.now()) } });
  // 悬浮窗（重新）加载完成后补发当前播放模式与鼠标热区状态，保证按钮/图标正确
  overlayWin.webContents.on('did-finish-load', () => {
    try { overlayWin.webContents.send('overlay:update', { playMode: lastPlayMode }); } catch {}
    try { overlayWin.webContents.send('overlay:update', { playing: lastPlaying }); } catch {}
    try { overlayWin.webContents.send('overlay:update', { show: overlayHoverInside }); } catch {}
    try { overlayWin.setIgnoreMouseEvents(!overlayHoverInside, { forward: true }); } catch {}
  });
//   overlayWin.webContents.openDevTools({ mode: 'detach' });
  overlayWin.setIgnoreMouseEvents(true, { forward: true });

  overlayWin.setSkipTaskbar(true);
  overlayWin.setAlwaysOnTop(true, 'screen-saver');  // 在所有层级之上但不夺焦点
  overlayWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  // 悬浮窗显隐变化时通知主窗口，用于播放条"词"按钮的两态显示
  const notifyOverlayVisible = () => {
    const v = !!(overlayWin && !overlayWin.isDestroyed() && overlayWin.isVisible());
    try { if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('overlay:visible', v); } catch {}
  };
  overlayWin.on('show', () => { overlayWin.setSkipTaskbar(true); notifyOverlayVisible(); });
  overlayWin.on('hide', notifyOverlayVisible);
  overlayWin.on('restore', () => overlayWin.setSkipTaskbar(true));
}


// 让被遮挡/最小化的渲染进程不被节流
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-background-timer-throttling');

// 主窗最小化时，保持 overlay 仍可见且不抢焦点
function bindMainWindowEvents() {
  if (!mainWin) return;
  mainWin.on('minimize', () => {
    if (overlayWin && !overlayWin.isDestroyed()) {
      try {
        overlayWin.showInactive();      // 显示但不抢焦点
        overlayWin.setSkipTaskbar(true);
      } catch {}
    }
  });
}

// —— 悬浮窗热区：主进程轮询鼠标位置，直接控制“可点/点穿”和工具栏显隐 ——
// 不依赖渲染进程的 mouseenter：沿着 setIgnoreMouseEvents(forward) 转发鼠标事件在 Windows 上不可靠，
// 隐藏/显示过一次后就可能不再转发，导致悬浮窗上的上一首/播放/下一首/关闭按钮永远出不来。
function startOverlayHoverWatcher() {
  setInterval(() => {
    if (!overlayWin || overlayWin.isDestroyed()) return;
    if (!overlayWin.isVisible()) {
      // 隐藏前若处于悬停状态，需要同步复位：清掉工具栏、恢复鼠标穿透，
      // 否则重新显示（鼠标已移出）时轮询不会再发更新，工具栏会残留且挡住下层点击
      if (overlayHoverInside) {
        overlayHoverInside = false;
        try { overlayWin.setIgnoreMouseEvents(true, { forward: true }); } catch {}
        try { overlayWin.webContents.send('overlay:update', { show: false }); } catch {}
      }
      return;
    }
    const b = overlayWin.getBounds();
    const p = screen.getCursorScreenPoint();
    const nowIn = p.x >= b.x && p.x <= b.x + b.width && p.y >= b.y && p.y <= b.y + b.height;
    if (nowIn === overlayHoverInside) return;
    overlayHoverInside = nowIn;
    try { overlayWin.setIgnoreMouseEvents(!nowIn, { forward: true }); } catch {}
    try { overlayWin.webContents.send('overlay:update', { show: nowIn }); } catch {}
  }, 120);
}

app.whenReady().then(() => {
  if (!gotSingleInstanceLock) return;   // 第二个实例直接退出，不再建窗
  createSplash();
  createMain();
  createOverlay();
  bindMainWindowEvents();
  startOverlayHoverWatcher();

  globalShortcut.register('CommandOrControl+Alt+L', () => {
    if (!overlayWin) return;
    if (overlayWin.isVisible()) overlayWin.hide();
    else overlayWin.showInactive();   // 用 showInactive，避免抢前台触发任务栏闪烁
  });

  // 新增：切换悬浮窗交互（点穿<->可点），并让工具栏可见几秒
  globalShortcut.register('CommandOrControl+Alt+O', () => {
    if (!overlayWin) return;
    const nowIgnore = overlayWin.isFocusable() === false; // 我们用 ignoreMouseEvents 来判定
    const next = !nowIgnore;
    overlayWin.setIgnoreMouseEvents(next, { forward: true });
    overlayWin.webContents.send('overlay:toolbar', { show: true });
    // 3 秒后自动恢复点穿（可按自己喜好调整/去掉）
    if (!next) {
      setTimeout(() => {
        overlayWin.setIgnoreMouseEvents(true, { forward: true });
        overlayWin.webContents.send('overlay:toolbar', { show: false });
      }, 3000);
    }
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMain();
      createOverlay();
    }
  });
  // 系统锁屏 / 休眠 / 关机 时彻底停止播放（渲染进程会释放音频设备）
  const stopForSystemSleep = () => {
    try {
      if (mainWin && !mainWin.isDestroyed()) {
        mainWin.webContents.send('player:suspend');
      }
    } catch {}
  };
  powerMonitor.on('suspend', stopForSystemSleep);
  powerMonitor.on('lock-screen', stopForSystemSleep);
  powerMonitor.on('shutdown', stopForSystemSleep);
});

app.setName('MusicL');
// 必须与 package.json 里 build.appId 保持一致：不一致时任务栏会把运行窗口和快捷方式当成两个应用，
// 图标分组/闪烁提醒（粉色高亮）就会落到错误的按钮上
app.setAppUserModelId('com.yourcompany.lyrics');
// 把用户数据目录放到当前目录下的 userData（或你喜欢的位置）true
app.setPath('userData', path.join(process.cwd(), 'userData'));

// —— 单实例：避免多开导致重复播放、多份悬浮窗同时抢音频设备 ——
// 注意：必须在 setPath('userData') 之后调用，锁文件才落在真正的用户数据目录里
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWin && !mainWin.isDestroyed()) {
      if (mainWin.isMinimized()) mainWin.restore();
      mainWin.show();
      mainWin.focus();
    }
  });
}


app.on('window-all-closed', () => {
  if (psbId !== null) { try { powerSaveBlocker.stop(psbId); } catch {} }
  if (process.platform !== 'darwin') app.quit();
});

app.on('browser-window-created', (_e, win) => {
  // 确保任何窗体默认不闪烁
  win.flashFrame(false);
});

// 应用退出前兜底销毁悬浮窗（防多实例/异常状态）
app.on('before-quit', () => {
  if (overlayWin && !overlayWin.isDestroyed()) {
    try { overlayWin.destroy(); } catch {}
  }
});

// ----- 首选项 IPC -----
ipcMain.handle('pref:get', async () => {
  return readSettings();
});
ipcMain.handle('pref:set', async (_evt, patch) => {
  return writeSettings(patch || {});
});


ipcMain.handle('picker:chooseRootDir', async () => {
  const ret = await dialog.showOpenDialog({
    properties: ['openDirectory']
  });
  if (ret.canceled || !ret.filePaths?.[0]) return null;
  return ret.filePaths[0];
});

const AUDIO_EXT = new Set(['.m4a', '.mp3', '.flac', '.wav', '.aac']);

ipcMain.handle('fs:scanAlbums', async (_evt, rootDir) => {
  try {
    if (!rootDir || !(await fs.pathExists(rootDir))) return [];
    const entries = await fs.readdir(rootDir, { withFileTypes: true });
    const albums = [];
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const dir = path.join(rootDir, e.name);
      let files;
      try { files = await fs.readdir(dir); } catch { continue; }
      const tracks = [];
      for (const fname of files) {
        const ext = path.extname(fname).toLowerCase();
        if (!AUDIO_EXT.has(ext)) continue;
        const fpath = path.join(dir, fname);
        try {
          const meta = await mm.parseFile(fpath);
          const title = meta.common?.title || path.parse(fname).name;
          const artist = meta.common?.artist || '';
          const duration = meta.format?.duration || 0;
          const lrcPath = fpath.replace(/\.[^.]+$/, '.lrc');
          const lrcFromSidecar = (await fs.pathExists(lrcPath)) ? await fs.readFile(lrcPath, 'utf8') : null;
          let embedded = '';
          if (meta.common?.lyrics && meta.common.lyrics.length) embedded = meta.common.lyrics.join('\n');
          if (!embedded && meta.native?.mp4) {
            const n = meta.native.mp4.find(t => t?.name === '©lyr' && typeof t.value === 'string');
            if (n) embedded = n.value;
          }
          // 繁体歌词统一转简体后再交给渲染进程（只在读取时转一次）
          tracks.push({ path: fpath, title, artist, duration, codec: meta.format?.codec || '', lrcSidecar: toSimplified(lrcFromSidecar), lrcEmbedded: toSimplified(embedded) });
        } catch (err) {
          console.warn('parse error', fpath, err?.message);
        }
      }
      if (tracks.length) {
        // albums.push({ name: e.name, dir, count: tracks.length, tracks });
        const coverPath = path.join(dir, 'cover.jpg');
        const cover = (await fs.pathExists(coverPath)) ? coverPath : null;
        albums.push({ name: e.name, dir, count: tracks.length, cover, tracks });
      }
    }
    albums.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
    return albums;
  } catch (e) {
    console.error(e);
    return [];
  }
});

ipcMain.handle('path:fileUrl', async (_evt, filePath) => {
  return pathToFileURL(filePath).href;
});

ipcMain.on('overlay:update', (_evt, payload) => {
  if (!overlayWin || overlayWin.isDestroyed()) return;

  const data = (typeof payload === 'string')
    ? { mode: 'plain', text: String(payload) }
    : (payload || {});

  // 记住当前播放模式，悬浮窗重建/刷新时补发一次
  if (data.playMode) lastPlayMode = data.playMode;
  if (typeof data.playing === 'boolean') lastPlaying = data.playing;

  overlayWin.webContents.send('overlay:update', data);
});

ipcMain.on('player:command', (_evt, cmd) => {
  if (!mainWin || mainWin.isDestroyed()) return;
//   console.log('player:command', cmd);
  mainWin.webContents.send('player:command', cmd);
});

// —— 进入/退出“可交互模式”（允许点击&拖动，并临时可获得焦点）
ipcMain.removeHandler('overlay:setInteract');
ipcMain.handle('overlay:setInteract', (_evt, enabled) => {
  if (!overlayWin) return;
  const en = !!enabled;
  overlayWin.setIgnoreMouseEvents(!en, { forward: true });
  overlayWin.setFocusable(false);
//   if (en) { try { overlayWin.focus(); } catch {} }
});

ipcMain.removeHandler('overlay:hide');
ipcMain.handle('overlay:hide', () => {
  if (!overlayWin || overlayWin.isDestroyed()) return false;
  try {
    overlayWin.hide();  // 只隐藏，不改 ignoreMouseEvents / focusable
    return true;
  } catch {
    return false;
  }
});

ipcMain.removeHandler('overlay:setVisible');
ipcMain.handle('overlay:setVisible', (_evt, visible) => {
  if (!overlayWin || overlayWin.isDestroyed()) {
    if (visible) {
      createOverlay();
      return true;
    }
    return false;
  }
  if (visible) overlayWin.showInactive();
  else overlayWin.hide();
  return overlayWin.isVisible();
});

ipcMain.removeHandler('overlay:getVisible');
ipcMain.handle('overlay:getVisible', () => {
  return !!(overlayWin && !overlayWin.isDestroyed() && overlayWin.isVisible());
});

ipcMain.removeHandler('overlay:toggle');
ipcMain.handle('overlay:toggle', () => {
  if (!overlayWin || overlayWin.isDestroyed()) {
    createOverlay();
    return true;
  }
  if (overlayWin.isVisible()) overlayWin.hide();
  else overlayWin.showInactive();
  return overlayWin.isVisible();
});

// —— 点穿开关（供复选框/老代码使用）
ipcMain.removeHandler('overlay:setIgnoreMouse');
ipcMain.handle('overlay:setIgnoreMouse', (_evt, flag) => {
  if (!overlayWin) return false;
  overlayWin.setIgnoreMouseEvents(!!flag, { forward: true });
  // 点穿时一般不需要焦点；关闭点穿时允许获得焦点，便于拖动/点击按钮
  overlayWin.setFocusable(!flag);
  return true;
});
