// overlay.js

const titleEl = document.getElementById('title');   // 歌名 - 歌手（右下角）
const prevEl = document.getElementById('prev');     // 刚播完的一句
const lineEl = document.getElementById('line');     // 正在播的一句
const nextEl = document.getElementById('next');     // 接下来的一句
const nudgeEl = document.getElementById('nudge');   // 轻提示

const btnClose = document.getElementById('btnClose');
const btnPrev = document.getElementById('btnPrev');
const btnToggle = document.getElementById('btnToggle');
const btnNext = document.getElementById('btnNext');
const btnMode = document.getElementById('btnMode');

const progressEl = document.getElementById('progress');
const progressFill = document.getElementById('progressFill');

let currentTitle = '';
let currentSubtitle = '';

// 播放进度条（点击跳转）
function setProgress(ratio) {
  if (!progressFill) return;
  const r = Math.max(0, Math.min(1, Number(ratio) || 0));
  progressFill.style.width = `${(r * 100).toFixed(2)}%`;
}

// 播放/暂停按钮状态：图标由 CSS 按 is-playing 切换
function setPlaying(v) {
  if (!btnToggle) return;
  const playing = !!v;
  btnToggle.classList.toggle('is-playing', playing);
  btnToggle.title = playing ? '暂停' : '播放';
}

// 播放模式：list 列表循环 / single 单曲循环 / shuffle 随机
const MODE_TITLE = {
  list: '列表循环',
  single: '单曲循环',
  shuffle: '随机播放'
};

function setModeIcon(mode) {
  if (!btnMode) return;
  const m = MODE_TITLE[mode] ? mode : 'list';
  btnMode.dataset.mode = m;
  btnMode.title = MODE_TITLE[m];
}

// 工具栏固定在窗口右上角，显隐挂在 body 上的 class
function setToolbarVisible(v) {
  document.body.classList.toggle('show-toolbar', !!v);
}

function safeApi(name) {
  return window.api && typeof window.api[name] === 'function'
    ? window.api[name]
    : null;
}

// 渲染标题：始终用「歌名 - 艺术家」的形式
function renderTitle() {
  if (!titleEl) return;

  const t = (currentTitle || '').trim();
  const s = (currentSubtitle || '').trim();
  const text = t ? (s ? `${t} - ${s}` : t) : '';

  if (!text) {
    titleEl.textContent = '';
    titleEl.style.display = 'none';
  } else {
    titleEl.textContent = text;
    titleEl.style.display = 'block';
  }
}

// ====== 接收主进程 / 主窗口发来的 overlay:update ======

safeApi('onOverlay')?.((payload) => {
  if (!payload) return;

  // 兼容：只带 show 的（主进程轮询鼠标位置后，用它控制工具栏显隐）
  if (payload.mode === undefined && payload.show !== undefined) {
    setToolbarVisible(!!payload.show);
    return;
  }

  // 主窗口同步过来的播放模式
  if (payload.playMode !== undefined) {
    setModeIcon(payload.playMode);
    return;
  }

  // 主窗口同步过来的播放进度（0~1）
  if (payload.progress !== undefined) {
    setProgress(payload.progress);
    return;
  }

  // 主窗口同步过来的播放/暂停状态
  if (payload.playing !== undefined) {
    setPlaying(payload.playing);
    return;
  }

  const mode = payload.mode;

  if (mode === 'title') {
    // 只更新曲目信息
    currentTitle = payload.title || '';
    currentSubtitle = payload.subtitle || '';
    renderTitle();

    if (prevEl) prevEl.textContent = '';
    lineEl.textContent = '';
    nextEl.textContent = '';

  } else if (mode === 'sync') {
    // 同步三行歌词：刚播完 / 正在播 / 接下来
    if (payload.title !== undefined) currentTitle = payload.title || '';
    if (payload.subtitle !== undefined) currentSubtitle = payload.subtitle || '';
    renderTitle();

    if (prevEl) prevEl.textContent = payload.prev || '';
    lineEl.textContent = payload.line || '';
    nextEl.textContent = payload.next || '';

  } else if (mode === 'plain') {
    // 纯文本模式（无时间轴 lrc）
    if (payload.title !== undefined) currentTitle = payload.title || '';
    if (payload.subtitle !== undefined) currentSubtitle = payload.subtitle || '';
    renderTitle();

    const first = (payload.text || '')
      .split(/\r?\n/)
      .find((s) => s.trim().length) || '';
    if (prevEl) prevEl.textContent = '';
    lineEl.textContent = first;
    nextEl.textContent = '';

  } else if (mode === 'nudge') {
    // 短暂提示
    if (!nudgeEl) return;
    nudgeEl.textContent = payload.text || '';
    nudgeEl.style.display = 'block';
    setTimeout(() => {
      nudgeEl.style.display = 'none';
    }, 1500);

  } else if (mode === 'none') {
    // 清空三行（歌名/歌手保留，无歌词的曲目仍能显示曲目信息）
    if (prevEl) prevEl.textContent = '';
    lineEl.textContent = '';
    nextEl.textContent = '';
  }
});

// ====== 悬浮交互 ======
// 显隐与“点穿”统一由主进程 startOverlayHoverWatcher() 按窗口范围轮询控制：
// 鼠标进入悬浮窗任意位置 -> 显示工具栏并允许点击；离开窗口 -> 隐藏并恢复点穿。
// 这里不再监听 #card 的 mouseenter/mouseleave，避免光标还在窗口内就被隐藏。

// ====== 顶部按钮 ======

// 关闭悬浮歌词
btnClose?.addEventListener('click', (e) => {
  e.stopPropagation();
  safeApi('overlayHide')?.();
});

// 上一首
btnPrev?.addEventListener('click', (e) => {
  e.stopPropagation();
//   console.log('点击上一首');
  safeApi('playerCommand')?.('prev');
});

// 播放 / 暂停
btnToggle?.addEventListener('click', (e) => {
//   console.log('点击play');
  e.stopPropagation();
  safeApi('playerCommand')?.('toggle');
});

// 下一首
btnNext?.addEventListener('click', (e) => {
//   console.log('点击next');
  e.stopPropagation();
  safeApi('playerCommand')?.('next');
});

// 切换播放模式（列表循环 -> 单曲循环 -> 随机）
btnMode?.addEventListener('click', (e) => {
  e.stopPropagation();
  safeApi('playerCommand')?.('mode');
});

// 点击进度条跳转（按点击位置换算比例）
progressEl?.addEventListener('click', (e) => {
  e.stopPropagation();
  const rect = progressEl.getBoundingClientRect();
  if (!rect.width) return;
  const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
  safeApi('playerCommand')?.({ type: 'seek', ratio });
});
