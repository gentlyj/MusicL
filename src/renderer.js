const $ = sel => document.querySelector(sel);
const albumsEl = $('#albums');
const tracksEl = $('#tracks');
const rootPathEl = $('#rootPath');
const pickBtn = $('#pickRoot');
const player = $('#player');
const nowLyric = $('#nowLyric');
const toggleOverlayBtn = $('#toggleOverlay');
const lockOverlayCk = $('#lockOverlay');

// 自定义控制条元素（如果 HTML 里有就用，没有就忽略，不会报错）
const btnPrev = $('#btnPrev');
const btnPlayPause = $('#btnPlayPause');
const btnNext = $('#btnNext');
const btnMode = $('#btnMode');
const pbTitle = $('#pbTrackTitle');
const pbCurrent = $('#pbCurrent');
const pbTotal = $('#pbTotal');
const pbProgressBg = $('#pbProgressBg');
const pbProgressFill = $('#pbProgressFill');

let ROOT = null;
let ALBUMS = [];
let currentAlbum = null;
let currentTrack = null;
let currentIndex = -1;          // 当前曲目索引（专辑内）
let currentAlbumIndex = -1;     // 当前正在查看的专辑索引
let playingAlbumIndex = -1;     // 当前真正正在播放的专辑索引（用于高亮）
let lrcList = [];
let lrcHint = -1;               // 初始化为 -1，保证开头第一句就能显示
let timerId = 0;
let lastTime = 0;
let lastProgressSent = 0;       // 悬浮窗进度节流用
let systemSuspended = false;   // 是否因系统锁屏/休眠而停止（为 true 时不许自动续播）

// 播放模式：list 列表循环 / single 单曲循环 / shuffle 随机
let playMode = 'list';

async function pickRoot() {
  const dir = await window.api.chooseRootDir();
  if (!dir) return;
  ROOT = dir;
  rootPathEl.textContent = dir;
  // 记住选择
  try { await window.api.prefSet({ lastRootDir: ROOT }); } catch {}
  await loadAlbums();
}

// 初始化 & 自动加载上次的目录
document.addEventListener('DOMContentLoaded', async () => {
  try {
    const pref = await window.api.prefGet();
    if (pref?.lastRootDir) {
      ROOT = pref.lastRootDir;
      rootPathEl.textContent = ROOT;      // 同步显示路径
      await loadAlbums();
    }
  } catch {}

  // 系统锁屏/休眠/关机时彻底停止播放，避免音频流让声卡一直持有电源请求、系统无法休眠
  if (window.api.onSystemSuspend) {
    window.api.onSystemSuspend(() => {
      stopForSystemSleep();
    });
  }

  updateModeButton();
});

async function loadAlbums() {
  albumsEl.innerHTML = '<div style="opacity:.65">扫描中…</div>';
  tracksEl.classList.add('hidden');

  // 重置当前状态，避免旧高亮残留
  currentAlbum = null;
  currentAlbumIndex = -1;
  currentTrack = null;
  currentIndex = -1;
  playingAlbumIndex = -1;

  ALBUMS = await window.api.scanAlbums(ROOT);
  await renderAlbums(); // 渲染需要异步取 file:// URL
}

async function renderAlbums() {
  if (!ALBUMS?.length) {
    albumsEl.innerHTML = '<div style="opacity:.65">没有找到包含音频的子文件夹。</div>';
    return;
  }

  // 批量把封面本地路径转为 file:// URL（没有封面的为 null）
  const coverUrls = await Promise.all(
    ALBUMS.map(a => a.cover ? window.api.fileUrl(a.cover) : Promise.resolve(null))
  );

  const html = ALBUMS.map((a, i) => {
    const url = coverUrls[i];
    const coverHtml = url
      ? `<img src="${url}" alt="cover" style="width:72px;height:72px;object-fit:cover;border-radius:10px;display:block;">`
      : `<div style="width:72px;height:72px;border-radius:10px;background:linear-gradient(135deg, rgba(255,255,255,.08), rgba(255,255,255,.02));display:flex;align-items:center;justify-content:center;font-size:12px;opacity:.6;">No Cover</div>`;

    return `
      <div class="album-card" data-i="${i}" style="display:flex;align-items:center;gap:12px;padding:10px 12px;border-radius:12px;background:rgba(255,255,255,.04);cursor:pointer;">
        <div class="album-cover" style="flex:0 0 auto;">${coverHtml}</div>
        <div class="album-meta-wrap" style="min-width:0;display:flex;flex-direction:column;gap:4px;">
          <div class="album-title" style="font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="${escapeHtml(a.name)}">${escapeHtml(a.name)}</div>
          <div class="album-meta" style="opacity:.7;font-size:12px;">${a.count} 首歌曲</div>
        </div>
      </div>
    `;
  }).join('');

  albumsEl.innerHTML = html;

  albumsEl.querySelectorAll('.album-card').forEach(card => {
    card.addEventListener('click', () => {
      const i = parseInt(card.dataset.i, 10);
      openAlbum(i);
    });
  });
}

function openAlbum(i) {
  currentAlbumIndex = i;
  currentAlbum = ALBUMS[i];

  const items = currentAlbum.tracks.map((t, idx) => `
    <div class="track" data-i="${idx}">
       <span class="playico" aria-hidden="true"></span>
       <div class="title">${escapeHtml(t.title || 'Untitled')}</div>
       <div class="artist" style="color:#9aa0aa">${escapeHtml(t.artist || '')}</div>
       <div class="time" title="${escapeHtml(t.codec || '')}">${formatDur(t.duration)}</div>
    </div>
  `).join('');

  tracksEl.innerHTML = `<h3 style="margin:8px 4px 10px">${escapeHtml(currentAlbum.name)}</h3>${items}`;
  tracksEl.classList.remove('hidden');

  tracksEl.querySelectorAll('.track').forEach(el => {
    el.addEventListener('click', () => {
      const idx = parseInt(el.dataset.i, 10);
      playTrack(idx);
    });
  });

  // 打开专辑后，根据当前播放信息刷新“正在播放”的标记
  applyPlayingMarker();
}

async function playTrack(idx) {
  if (!currentAlbum) return;

  systemSuspended = false;   // 用户主动播放，解除休眠锁定
  currentIndex = idx;
  currentTrack = currentAlbum.tracks[idx];
  // 记录：当前播放属于哪一个专辑
  playingAlbumIndex = currentAlbumIndex;

  // 简单标注可能不被 Chromium 支持的编解码（典型：ALAC）
  const codec = (currentTrack.codec || '').toLowerCase();
  if (codec.includes('alac')) {
    nowLyric.textContent = '此音频为 ALAC（Apple Lossless），Chromium 可能不支持直接播放。请先转为 AAC/MP3，或用 ffmpeg 转码。';
  }

  const url =
    (await window.api.getPlayablePath?.(currentTrack.path, codec)) ||
    (await window.api.fileUrl(currentTrack.path));

  player.src = url;

  // 更新自定义控制条标题和初始进度（如果有这些元素）
  const title = currentTrack.title || 'Untitled';
  const artist = currentTrack.artist || '';
  if (pbTitle) {
    pbTitle.textContent = artist ? `${title} - ${artist}` : title;
  }
  if (pbCurrent) pbCurrent.textContent = '00:00';
  if (pbTotal) pbTotal.textContent = formatDur(currentTrack.duration || 0);
  if (pbProgressFill) pbProgressFill.style.width = '0%';

  try {
    await player.play();
  } catch (e) {
    console.warn('play() failed', e);
  }

  // 歌词预备：确保“第一句”不会被跳过
  const rawLrc = currentTrack.lrcSidecar || currentTrack.lrcEmbedded || '';
  lrcList = rawLrc && rawLrc.includes('[') ? window.LRC.parse(rawLrc) : [];
  lrcHint = -1;
  lastProgressSent = 0;   // 新歌从头开始，尽快刷新悬浮窗进度条
  nowLyric.textContent = '';

  // 未开始播放时也预告第一句；歌名/歌手显示在悬浮窗右下角
  window.api.sendOverlay({
    mode: 'sync',
    title,
    subtitle: artist,
    prev: '',
    line: '',
    next: lrcList[0]?.text || ''
  });

  // 立即跑一次 tick
  tick();
  startTicker();

  // 切歌后立刻刷新“正在播放”的标记
  applyPlayingMarker();
}

// —— 歌词同步定时器：只在真正播放时运行 ——
function startTicker() {
  clearInterval(timerId);
  timerId = setInterval(tick, 120);
}
function stopTicker() {
  clearInterval(timerId);
  timerId = 0;
}

// —— 系统锁屏 / 休眠 / 关机：停止播放并释放音频设备 ——
// 只 pause 不够：Chromium 仍会保留音频输出流，Windows 上声卡驱动的电源请求会让系统休眠不了
function stopForSystemSleep() {
  systemSuspended = true;
  stopTicker();
  try {
    player.pause();
    player.removeAttribute('src');   // 断开媒体源
    player.load();                   // 真正释放音频输出流
  } catch {}
  lrcList = [];
  lrcHint = -1;
  if (nowLyric) nowLyric.textContent = '';
  if (btnPlayPause) {
    btnPlayPause.classList.remove('is-playing');
    btnPlayPause.title = '播放';
  }
  if (pbProgressFill) pbProgressFill.style.width = '0%';
  if (pbCurrent) pbCurrent.textContent = '00:00';
  window.api.sendOverlay({ mode: 'none' });
  window.api.sendOverlay({ progress: 0 });
  window.api.sendOverlay({ playing: false });
}

function tick() {
  const sec = player.currentTime || 0;
  lastTime = sec;

  // 自定义进度条 & 时间（如果对应元素存在）
  const dur = player.duration || currentTrack?.duration || 0;
  if (pbCurrent) pbCurrent.textContent = formatDur(sec);
  if (pbTotal && dur) pbTotal.textContent = formatDur(dur);
  if (pbProgressFill && dur > 0) {
    const ratio = Math.max(0, Math.min(1, sec / dur));
    pbProgressFill.style.width = `${ratio * 100}%`;
  }

  // 同步进度到悬浮窗进度条（节流 ~250ms，避免每 120ms 都发一次 IPC）
  const nowMs = Date.now();
  if (nowMs - lastProgressSent >= 250) {
    lastProgressSent = nowMs;
    const ratio = dur > 0 ? Math.max(0, Math.min(1, sec / dur)) : 0;
    window.api.sendOverlay({ progress: ratio });
  }

  // 歌词同步（三行：刚播完 / 正在播 / 接下来）
  if (lrcList.length) {
    const i = window.LRC.locate(lrcList, sec, lrcHint < 0 ? 0 : lrcHint);
    if (i !== -1) {
      if (i !== lrcHint) {
        lrcHint = i;
        const prev = lrcList[i - 1]?.text || '';
        const line = lrcList[i].text;
        const next = lrcList[i + 1]?.text || '';
        nowLyric.textContent = line;
        window.api.sendOverlay({ mode: 'sync', prev, line, next });
      }
    } else if (lrcHint !== -1) {
      // 回到第一句之前：只预告接下来要播的第一句
      lrcHint = -1;
      nowLyric.textContent = '';
      window.api.sendOverlay({
        mode: 'sync',
        prev: '',
        line: '',
        next: lrcList[0]?.text || ''
      });
    }
  } else if (currentTrack?.lrcEmbedded) {
    const first = currentTrack.lrcEmbedded
      .split(/\r?\n/)
      .find(s => s.trim().length);
    nowLyric.textContent = first || '';
    window.api.sendOverlay({ mode: 'plain', text: currentTrack.lrcEmbedded });
  } else {
    nowLyric.textContent = '';
    window.api.sendOverlay({ mode: 'none' });
  }
}

// —— 播放结束：根据模式切下一首（休眠停止状态下不续播） ——
player.addEventListener('ended', () => {
  if (systemSuspended) return;
  playNextByMode();
});

function playPrevByMode() {
  if (!currentAlbum || currentIndex < 0) return;
  const total = currentAlbum.tracks.length;
  if (!total) return;

  if (playMode === 'shuffle') {
    if (total === 1) return;
    let idx;
    do {
      idx = Math.floor(Math.random() * total);
    } while (idx === currentIndex);
    playTrack(idx);
  } else {
    const prev = (currentIndex - 1 + total) % total;
    playTrack(prev);
  }
}

// 按比例跳转（悬浮窗进度条点击）
function seekToRatio(ratio) {
  const dur = player.duration;
  if (!isFinite(dur) || dur <= 0) return;
  const r = Math.max(0, Math.min(1, Number(ratio) || 0));
  player.currentTime = r * dur;
  // 暂停时 ticker 不在运行，这里直接刷新本地与悬浮窗进度，保证点击后立刻反馈
  if (pbProgressFill) pbProgressFill.style.width = `${r * 100}%`;
  if (pbCurrent) pbCurrent.textContent = formatDur(r * dur);
  lastProgressSent = Date.now();
  window.api.sendOverlay({ progress: r });
}

function togglePlay() {
  if (!player.src) {
    // 休眠后音频源已被释放：按播放键重新载入当前曲目
    if (currentAlbum && currentIndex >= 0) playTrack(currentIndex);
    return;
  }
  if (player.paused) {
    player.play().catch(() => {});
  } else {
    player.pause();
  }
}

function playNextByMode() {
  if (!currentAlbum || currentIndex < 0) return;
  const total = currentAlbum.tracks.length;
  if (!total) return;

  if (playMode === 'single') {
    playTrack(currentIndex);
  } else if (playMode === 'shuffle') {
    if (total === 1) {
      playTrack(currentIndex);
    } else {
      let idx;
      do {
        idx = Math.floor(Math.random() * total);
      } while (idx === currentIndex);
      playTrack(idx);
    }
  } else {
    // 列表循环
    const next = (currentIndex + 1) % total;
    playTrack(next);
  }
}

// —— 点击自定义进度条进行跳转（如果存在对应元素） ——
if (pbProgressBg) {
  pbProgressBg.addEventListener('click', (e) => {
    if (!player || !isFinite(player.duration) || player.duration <= 0) return;
    const rect = pbProgressBg.getBoundingClientRect();
    const ratio = (e.clientX - rect.left) / rect.width;
    const t = Math.max(0, Math.min(1, ratio));
    player.currentTime = t * player.duration;
    // 歌词同步由 seeked 事件负责
  });
}

// —— 处理拖动进度条（回到开头 / 中途跳转）——
player.addEventListener('seeked', () => {
  const t = player.currentTime || 0;
  if (!lrcList.length) return;

  // 先清掉标题 hold，允许马上显示歌词
  window.api.sendOverlay({ mode: 'hold-clear' });

  if (t < 1.0) {
    // 视作回到开头：重置歌词索引，预告第一句
    lrcHint = -1;
    nowLyric.textContent = '';
    window.api.sendOverlay({
      mode: 'sync',
      title: currentTrack?.title || 'Untitled',
      subtitle: currentTrack?.artist || '',
      prev: '',
      line: '',
      next: lrcList[0]?.text || ''
    });
    tick();
  } else {
    // 中途跳转：从头定位，并立刻把这三行推到 UI
    const i = window.LRC.locate(lrcList, t, 0);
    lrcHint = i; // 可能是 -1（跳到时间轴第一句之前）
    if (i >= 0) {
      const prev = lrcList[i - 1]?.text || '';
      const line = lrcList[i].text;
      const next = lrcList[i + 1]?.text || '';
      nowLyric.textContent = line;
      window.api.sendOverlay({ mode: 'sync', prev, line, next });
    } else {
      // 跳到第一句之前：当前行为空，只给下一句提示
      nowLyric.textContent = '';
      window.api.sendOverlay({
        mode: 'sync',
        prev: '',
        line: '',
        next: lrcList[0]?.text || ''
      });
    }
  }
});

// —— 给当前曲目行加 .playing 标记（只影响当前专辑面板） ——
function applyPlayingMarker() {
  if (!tracksEl || currentAlbumIndex < 0) return;
  const rows = tracksEl.querySelectorAll('.track');

  // 如果当前面板打开的专辑不是正在播放的专辑，清除所有高亮
  if (currentAlbumIndex !== playingAlbumIndex || currentIndex < 0) {
    rows.forEach(el => el.classList.remove('playing'));
    return;
  }

  rows.forEach((el, idx) => {
    if (idx === currentIndex) el.classList.add('playing');
    else el.classList.remove('playing');
  });
}

// —— 播放模式按钮 —— 
function updateModeButton() {
  if (btnMode) {
    // 图标由 CSS 按 data-mode 切换，这里只切状态 + 文案
    btnMode.dataset.mode = playMode;
    if (playMode === 'list') btnMode.title = '列表循环';
    else if (playMode === 'single') btnMode.title = '单曲循环';
    else btnMode.title = '随机播放';
  }
  // 同步给悬浮歌词栏的模式按钮
  window.api.sendOverlay({ playMode });
}

function cycleMode() {
  if (playMode === 'list') playMode = 'single';
  else if (playMode === 'single') playMode = 'shuffle';
  else playMode = 'list';
  updateModeButton();
}

if (btnMode) {
  btnMode.addEventListener('click', cycleMode);
}

// —— 自定义控件：上一首 / 播放暂停 / 下一首 —— 
if (btnPlayPause) {
  btnPlayPause.addEventListener('click', togglePlay);
}
if (btnPrev) {
  btnPrev.addEventListener('click', playPrevByMode);
}
if (btnNext) {
  btnNext.addEventListener('click', () => {
    playNextByMode();
  });
}

if (window.api.onPlayerCommand) {
  window.api.onPlayerCommand((cmd) => {
    // 悬浮窗进度条：{ type:'seek', ratio }
    if (cmd && typeof cmd === 'object') {
      if (cmd.type === 'seek') seekToRatio(cmd.ratio);
      return;
    }
    switch (cmd) {
      case 'prev':
        playPrevByMode();
        break;
      case 'next':
        playNextByMode();
        break;
      case 'toggle':
        togglePlay();
        break;
      case 'pause':
        if (!player.paused) player.pause();
        break;
      case 'mode':
        cycleMode();
        break;
    }
  });
}


// 播放/暂停按钮图标跟随实际状态
player.addEventListener('play', () => {
  startTicker();
  if (btnPlayPause) {
    btnPlayPause.classList.add('is-playing');
    btnPlayPause.title = '暂停';
  }
  window.api.sendOverlay({ playing: true });   // 同步悬浮窗按钮状态
});
player.addEventListener('pause', () => {
  stopTicker();
  if (btnPlayPause) {
    btnPlayPause.classList.remove('is-playing');
    btnPlayPause.title = '播放';
  }
  window.api.sendOverlay({ playing: false });
});

// 工具函数
function escapeHtml(s) {
  return (s || '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[c]);
}
function formatDur(d) {
  if (!d || !isFinite(d)) return '00:00';
  const m = Math.floor(d / 60), s = Math.floor(d % 60);
  return `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
}

// 顶部按钮
pickBtn.addEventListener('click', pickRoot);

// “词”按钮两态：开启（悬浮歌词显示中）与关闭
function applyOverlayBtnState(visible) {
  if (!toggleOverlayBtn) return;
  toggleOverlayBtn.classList.toggle('on', !!visible);
  toggleOverlayBtn.title = visible
    ? '隐藏桌面歌词 (Ctrl+Alt+L)'
    : '显示桌面歌词 (Ctrl+Alt+L)';
}

// 初始化与主进程显隐变化（含 Ctrl+Alt+L、悬浮窗内 ×）同步
window.api.overlayGetVisible?.().then(applyOverlayBtnState).catch(() => {});
window.api.onOverlayVisible?.((v) => applyOverlayBtnState(v));

toggleOverlayBtn.addEventListener('click', async () => {
  const visible = await window.api.overlayToggle(); // 真正 show/hide 悬浮窗
  applyOverlayBtnState(visible);
});

lockOverlayCk.addEventListener('change', () => {
  window.api.overlayIgnoreMouse(lockOverlayCk.checked);
});

// ====== 设置面板（目录、点穿等收进齿轮按钮） ======
const settingsBtn = $('#btnSettings');
const settingsPanel = $('#settingsPanel');

settingsBtn?.addEventListener('click', (e) => {
  e.stopPropagation();
  settingsPanel.classList.toggle('hidden');
});

// 点击面板外部或按 Esc 收起
document.addEventListener('click', (e) => {
  if (!settingsPanel || settingsPanel.classList.contains('hidden')) return;
  if (settingsPanel.contains(e.target) || settingsBtn.contains(e.target)) return;
  settingsPanel.classList.add('hidden');
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') settingsPanel?.classList.add('hidden');
});
