'use strict';
/**
 * Electron 主进程
 * - 提供 IPC 接口给渲染进程查询状态 / 手动触发开关
 * - 内置 6 小时巡检定时器
 */
const { app, BrowserWindow, ipcMain, Tray, Menu, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const { Ipv6Service } = require('./ipv6-service');
const autostart = require('./autostart');

const CONFIG_PATH = path.join(__dirname, 'config.json');
// 打包后 __dirname 在 asar 内不可写，日志改写到 exe 同级 data 目录
// 日志目录定位：
//  - 目录版(dir)：exe 同级 data/logs
//  - 单文件版(portable)：exe 被解压到临时目录运行，process.execPath 指向临时目录；
//    但 electron-builder 会注入 PORTABLE_EXECUTABLE_FILE 指向用户真正双击的那个 exe，
//    用它定位，日志才不会随临时目录被清理。
const RAW_EXE = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
const EXE_DIR = path.dirname(RAW_EXE);
const IS_PORTABLE = !!process.env.PORTABLE_EXECUTABLE_FILE;
const APP_DATA_DIR = path.join(EXE_DIR, 'data');
let LOG_DIR = path.join(APP_DATA_DIR, 'logs');
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 小时

function initDataDir() {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
  } catch (_) {}
}

let mainWindow = null;
let tray = null;
let timer = null;
let service = null;

function log(level, msg) {
  const ts = new Date().toISOString().replace('T', ' ').slice(0, 19);
  const line = `[${ts}] [${level}] ${msg}`;
  console.log(line);
  try {
    if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
    const f = path.join(LOG_DIR, `ipv6-${new Date().toISOString().slice(0, 10)}.log`);
    fs.appendFileSync(f, line + '\n', 'utf8');
  } catch (e) {
    console.log('写日志失败:', e.message);
  }
}

/** 追加一条用户可见的运行日志（时间戳 + 中文说明），供界面展示 */
function logEvent(msg) {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  const ts = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  const line = `[${ts}] [EVENT] ${msg}`;
  try {
    if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
    const f = path.join(LOG_DIR, `ipv6-${new Date().toISOString().slice(0, 10)}.log`);
    fs.appendFileSync(f, line + '\n', 'utf8');
  } catch (e) {
    console.log('写日志失败:', e.message);
  }
}

function loadConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    return Object.assign({}, Ipv6Service.DEFAULTS, raw);
  } catch (_) {
    return Object.assign({}, Ipv6Service.DEFAULTS);
  }
}

function getService() {
  if (!service) service = new Ipv6Service(loadConfig());
  return service;
}

/* ---------- 渲染进程通信 ---------- */
function sendStatus(payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('status-update', payload);
  }
}

/* ---------- 本机 IPv6 地址 ---------- */
const os = require('os');

/** 读取本机 IPv6 全局地址（优先与路由器 PD 前缀匹配的那个） */
function getLocalIpv6() {
  const out = { addresses: [], primary: '' };
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const ni of ifaces[name] || []) {
      const fam = typeof ni.family === 'number' ? ni.family : ni.family === 'IPv6' ? 6 : 4;
      if (fam !== 6) continue;
      const a = (ni.address || '').split('%')[0];
      if (!a || a === '::1') continue;
      if (a.startsWith('fe80:') || a.startsWith('fc') || a.startsWith('fd')) continue;
      out.addresses.push(a);
    }
  }
  out.primary = out.addresses[0] || '';
  return out;
}

async function collectStatus(extra = {}) {
  try {
    const state = await getService().readState();
    return Object.assign({ ok: true, state, local: getLocalIpv6() }, extra);
  } catch (e) {
    return { ok: false, error: e.message, state: null, local: getLocalIpv6() };
  }
}

function registerIpc() {
  // 自定义标题栏按钮
  ipcMain.on('win:minimize', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.minimize();
  });
  ipcMain.on('win:close', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
  });

  ipcMain.handle('autostart:get', async () => {
    try {
      return { ok: true, ...(await autostart.getAutostart()) };
    } catch (e) {
      return { ok: false, error: e.message, enabled: false };
    }
  });

  ipcMain.handle('autostart:set', async (_e, enabled) => {
    try {
      const r = await autostart.toggleAutostart(!!enabled);
      log('INFO', `[自启] ${r.enabled ? '已开启开机自启' : '已关闭开机自启'}`);
      logEvent(r.enabled ? '已开启开机自启' : '已关闭开机自启');
      sendStatus({ type: 'autostart', autostart: r });
      return { ok: true, ...r };
    } catch (e) {
      log('ERROR', `[自启] 设置失败: ${e.message}`);
      logEvent('开机自启设置失败：' + e.message);
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('status:get', async () => {
    const cfg = loadConfig();
    const status = await collectStatus();
    let auto = { enabled: false, command: '' };
    try {
      auto = await autostart.getAutostart();
    } catch (_) {}
    return Object.assign({
      config: { base: cfg.base, sn: cfg.sn, intervalHours: CHECK_INTERVAL_MS / 3600000 },
      autostart: auto,
    }, status);
  });

  ipcMain.handle('action:check', async () => {
    log('INFO', '[手动] 触发检测');
    const s = getService();
    try {
      const state = await s.readState();
      log('INFO', `[手动] 检测结果: ${state.ok ? '正常' : '缺失 - ' + state.reason}`);
      logEvent(state.ok ? '巡检完成，状态正常' : '巡检完成，状态异常：' + state.reason);
      sendStatus({ type: 'check', state });
      return { ok: true, state };
    } catch (e) {
      log('ERROR', `[手动] 检测失败: ${e.message}`);
      logEvent('巡检失败：' + e.message);
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('action:off', async () => {
    log('WARN', '[手动] 关闭 IPv6');
    logEvent('手动关闭 IPv6');
    sendStatus({ type: 'progress', phase: 'off', message: '正在关闭 IPv6…' });
    try {
      await getService().ipv6Off();
      log('INFO', '[手动] IPv6 已关闭');
      logEvent('IPv6 已关闭');
      const status = await collectStatus();
      sendStatus(Object.assign({ type: 'result', action: 'off' }, status));
      return { ok: true };
    } catch (e) {
      log('ERROR', `[手动] 关闭失败: ${e.message}`);
      logEvent('关闭失败：' + e.message);
      sendStatus({ type: 'error', message: e.message });
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('action:on', async () => {
    log('WARN', '[手动] 开启 IPv6');
    logEvent('手动开启 IPv6');
    sendStatus({ type: 'progress', phase: 'on', message: '正在开启 IPv6…' });
    try {
      await getService().ipv6On();
      log('INFO', '[手动] IPv6 已开启');
      logEvent('IPv6 已开启，等待前缀下发');
      const status = await collectStatus();
      sendStatus(Object.assign({ type: 'result', action: 'on' }, status));
      return { ok: true };
    } catch (e) {
      log('ERROR', `[手动] 开启失败: ${e.message}`);
      logEvent('开启失败：' + e.message);
      sendStatus({ type: 'error', message: e.message });
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('action:toggle', async () => {
    log('WARN', '[手动] 重置 IPv6：关闭 → 等待 20 秒 → 开启');
    logEvent('手动重置 IPv6：关闭 → 等待20秒 → 开启');
    try {
      const result = await getService().toggle({
        onProgress: p => {
          log('INFO', `[手动] ${p.message}`);
          sendStatus(Object.assign({ type: 'progress' }, p));
        },
      });
      const status = await collectStatus();
      sendStatus(Object.assign({ type: 'result', action: 'toggle' }, status, { repairResult: result }));
      if (!result.success) {
        logEvent('重置失败：' + (result.reason || '未知'));
        return { ok: false, error: result.reason || '重置失败' };
      }
      logEvent('重置完成，前缀已重新下发');
      return { ok: true, result };
    } catch (e) {
      log('ERROR', `[手动] 重置失败: ${e.message}`);
      logEvent('重置失败：' + e.message);
      sendStatus({ type: 'error', message: e.message });
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('log:tail', async (_e, n = 100) => {
    try {
      const files = fs.readdirSync(LOG_DIR).filter(f => f.startsWith('ipv6-') && f.endsWith('.log')).sort();
      if (!files.length) return [];
      const content = fs.readFileSync(path.join(LOG_DIR, files[files.length - 1]), 'utf8');
      // 只返回用户可见事件（[EVENT]），过滤内部调试行
      return content
        .split('\n')
        .filter(l => l.includes('[EVENT]'))
        .slice(-n);
    } catch (_) {
      return [];
    }
  });
}

/* ---------- 定时巡检 ---------- */
async function scheduledCheck() {
  log('INFO', '===== 定时巡检开始 =====');
  try {
    const s = getService();
    const state = await s.readState();
    if (state.ok) {
      log('INFO', `巡检正常: prefix=${state.prefix} ip6=${state.ip6}`);
      logEvent('巡检完成，状态正常');
      sendStatus({ type: 'check', state, scheduled: true });
      return;
    }
    log('WARN', `巡检发现异常: ${state.reason}，开始自愈`);
    logEvent('巡检发现异常：' + state.reason + '，开始自愈');
    sendStatus({ type: 'progress', phase: 'detected-missing', message: `巡检发现异常：${state.reason}` });
    const result = await s.toggle({
      onProgress: p => {
        log('INFO', p.message);
        sendStatus(Object.assign({ type: 'progress' }, p));
      },
    });
    if (result.success) {
      log('INFO', `自愈成功: ${result.prefix}`);
      logEvent('自愈完成，前缀已重新下发');
    } else {
      log('ERROR', `自愈失败: ${result.reason}`);
      logEvent('自愈失败：' + result.reason);
    }
    const status = await collectStatus();
    sendStatus(Object.assign({ type: 'result', action: 'scheduled' }, status, { repairResult: result }));
  } catch (e) {
    log('ERROR', `定时巡检异常: ${e && e.stack ? e.stack : e}`);
  }
}

function scheduleCheck() {
  if (timer) clearInterval(timer);
  timer = setInterval(scheduledCheck, CHECK_INTERVAL_MS);
  log('INFO', `定时巡检已启动，间隔 ${CHECK_INTERVAL_MS / 3600000} 小时`);
  // 启动 30 秒后先跑一次，避免打开界面时一片空白
  setTimeout(scheduledCheck, 30000);
}

/* ---------- 窗口与托盘 ---------- */
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 462,
    height: 482,
    minWidth: 440,
    minHeight: 430,
    resizable: true,
    maximizable: false,
    useContentSize: true,
    title: '锐捷 IPv6 监控',
    backgroundColor: '#f4f5f7',
    // 自定义标题栏：原生标题无法把文字单独靠右
    frame: false,
    titleBarStyle: 'hidden',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // 去掉默认菜单栏（File/Edit/View/Window 无用）
  mainWindow.setMenuBarVisibility(false);
  Menu.setApplicationMenu(null);

  mainWindow.loadFile('index.html');

  // 内容高度自适应：窗口随卡片内容缩放，避免出现外层滚动条或大片留白
  const resizeToContent = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.executeJavaScript(
      '(() => { const c = document.querySelector(".card"); const t = document.querySelector(".titlebar");' +
      ' return c ? Math.ceil(c.getBoundingClientRect().height) + (t ? Math.ceil(t.getBoundingClientRect().height) : 0) + 13 : 0; })()'
    ).then(h => {
      if (h && Math.abs(h - mainWindow.getContentBounds().height) > 2) {
        mainWindow.setContentBounds(
          Object.assign({}, mainWindow.getContentBounds(), { height: h })
        );
      }
    }).catch(() => {});
  };

  mainWindow.webContents.on('did-finish-load', () => setTimeout(resizeToContent, 300));
  mainWindow.webContents.on('did-resize', () => setTimeout(resizeToContent, 120));

  mainWindow.on('close', e => {
    if (!app.isQuitting) {
      e.preventDefault();
      mainWindow.hide();
    }
  });
}

function createTray() {
  // 动态生成托盘图标（16x16 圆形状态灯），避免依赖外部图片文件
  const size = 16;
  const buf = Buffer.alloc(size * size * 4);
  const cx = 7.5;
  const cy = 7.5;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const d = Math.sqrt((x - cx) ** 2 + (y - cy) ** 2);
      const i = (y * size + x) * 4;
      if (d <= 7) {
        buf[i] = 34;
        buf[i + 1] = 197;
        buf[i + 2] = 94;
        buf[i + 3] = 255;
      } else {
        buf[i + 3] = 0;
      }
    }
  }
  const icon = nativeImage.createFromBuffer(buf, { width: size, height: size });
  tray = new Tray(icon);
  tray.setToolTip('锐捷 IPv6 监控');

  const refreshTray = async () => {
    let autoOn = false;
    try {
      autoOn = (await autostart.getAutostart()).enabled;
    } catch (_) {}
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: '显示主窗口', click: () => (mainWindow ? (mainWindow.show(), mainWindow.focus()) : createWindow()) },
        { label: '立即检测', click: () => scheduledCheck() },
        { type: 'separator' },
        {
          label: '开机自启',
          type: 'checkbox',
          checked: autoOn,
          click: item => {
            autostart
              .toggleAutostart(item.checked)
              .then(r => {
                log('INFO', `[自启] ${r.enabled ? '已开启开机自启' : '已关闭开机自启'}`);
                logEvent(r.enabled ? '已开启开机自启' : '已关闭开机自启');
                refreshTray();
                sendStatus({ type: 'autostart', autostart: r });
              })
              .catch(e => log('ERROR', `[自启] 设置失败: ${e.message}`));
          },
        },
        { type: 'separator' },
        { label: '退出', click: () => { app.isQuitting = true; app.quit(); } },
      ])
    );
  };

  refreshTray();
  tray.on('click', () => (mainWindow ? (mainWindow.show(), mainWindow.focus()) : createWindow()));
}

app.whenReady().then(() => {
  initDataDir();
  registerIpc();
  createWindow();
  createTray();
  scheduleCheck();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
    else mainWindow.show();
  });
});

app.on('window-all-closed', () => {
  // 托盘常驻，不退出
});

app.on('before-quit', () => {
  app.isQuitting = true;
});
