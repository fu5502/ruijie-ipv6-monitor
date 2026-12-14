'use strict';
/**
 * 开机自启管理（Windows 注册表 Run 键）
 *
 * 注册位置：HKCU\Software\Microsoft\Windows\CurrentVersion\Run
 * 用 HKCU 而非 HKLM —— 不需要管理员权限，普通用户即可开关。
 *
 * 实现采用三级策略，逐级降级：
 *  1) Electron 原生 app.setLoginItemSettings —— 内部直调 Win32 API，不 fork 外部进程，最干净
 *  2) reg.exe（系统自带）
 *  3) powershell.exe Set-ItemProperty
 * 后两级用于原生 API 不可用时的兜底。三条路径都写同一个注册表键，行为一致。
 *
 * 注册的命令行必须指向"用户真正会双击的那个 exe"：
 *  - 目录版(dir)：process.execPath 即为真实 exe
 *  - 单文件版(portable)：electron-builder 注入 PORTABLE_EXECUTABLE_FILE 指向真实 exe，
 *    而 process.execPath 是临时解压目录里的副本，必须用前者，否则重启后自启会失败。
 */
const { execFile } = require('child_process');
const fs = require('fs');

const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const PS_KEY = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const VALUE_NAME = 'RuijieIPv6Monitor';

// 延迟注入 Electron app（该模块在 Node CLI 下也能 require）
let electronApp = null;
try {
  electronApp = require('electron').app || null;
} catch (_) {
  electronApp = null;
}

/* ---------------- 底层执行 ---------------- */
function run(cmd, args, { allowFail = false } = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { windowsHide: true, timeout: 10000, encoding: 'utf8' }, (err, stdout, stderr) => {
      const out = String(stdout || '');
      const errText = String(stderr || '');
      if (err) {
        if (allowFail) return resolve({ ok: false, stdout: out, stderr: errText, err });
        return reject(new Error(`${cmd} 执行失败: ${errText || err.message}`));
      }
      resolve({ ok: true, stdout: out, stderr: errText });
    });
  });
}

/** PowerShell 单行脚本执行（参数以 base64 传递，避免引号转义地狱） */
function runPs(script) {
  const b64 = Buffer.from(script, 'utf16le').toString('base64');
  return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-EncodedCommand', b64]);
}

/* ---------------- 读 ---------------- */
async function readRunValue() {
  // 1) 注册表直读（reg.exe）
  try {
    const r = await run('reg', ['query', RUN_KEY, '/v', VALUE_NAME], { allowFail: true });
    if (r.ok) {
      const m = r.stdout.match(/REG_SZ\s+(.+)/);
      if (m) return m[1].trim();
    }
  } catch (_) {
    /* reg.exe 被拦截 → 走 PowerShell */
  }
  // 2) PowerShell 回退
  try {
    const r = await runPs(
      `$v = (Get-ItemProperty -Path '${PS_KEY}' -Name '${VALUE_NAME}' -ErrorAction SilentlyContinue).'${VALUE_NAME}'; if ($v) { Write-Output $v }`
    );
    const v = String(r.stdout || '').trim();
    return v || null;
  } catch (_) {
    return null;
  }
}

/* ---------------- 写 ---------------- */
/**
 * 是否可以安全使用 Electron 原生 API。
 *
 * 关键限制：原生 setLoginItemSettings 注册的是 app 自身的 exe 路径。
 *  - 目录版(dir)：process.execPath 就是真实 exe → 可以用原生 API
 *  - 单文件版(portable)：process.execPath 是临时解压目录里的副本，
 *    用原生 API 会注册到临时路径，重启后必然失效 → 必须走注册表精确写真实路径
 */
function canUseNative() {
  if (!electronApp || typeof electronApp.setLoginItemSettings !== 'function') return false;
  return !process.env.PORTABLE_EXECUTABLE_FILE;
}

async function writeRunValue(cmd) {
  // 1) Electron 原生（仅目录版可用）
  if (canUseNative()) {
    try {
      electronApp.setLoginItemSettings({
        openAtLogin: true,
        path: getRealExePath(),
        args: [],
      });
      await sleep(500);
      let nativeOk = false;
      try {
        const s = electronApp.getLoginItemSettings();
        nativeOk = !!s && (s.openAtLogin === true ||
          (Array.isArray(s.launchItems) && s.launchItems.some(i => i.enabled)));
      } catch (_) {}
      if (nativeOk) return true;
    } catch (_) {
      /* 继续降级 */
    }
  }
  // 2) reg.exe
  try {
    await run('reg', ['add', RUN_KEY, '/v', VALUE_NAME, '/t', 'REG_SZ', '/d', cmd, '/f']);
    return true;
  } catch (_) {
    // 3) PowerShell 回退
    const esc = cmd.replace(/'/g, "''");
    await runPs(
      `New-Item -Path '${PS_KEY}' -Force | Out-Null; ` +
      `Set-ItemProperty -Path '${PS_KEY}' -Name '${VALUE_NAME}' -Value '${esc}' -Type String`
    );
    return true;
  }
}

/* ---------------- 删 ---------------- */
async function deleteRunValue() {
  // 1) Electron 原生（仅目录版）
  if (canUseNative()) {
    try {
      electronApp.setLoginItemSettings({ openAtLogin: false, path: getRealExePath() });
    } catch (_) {
      /* 继续降级 */
    }
  }
  // 2) reg.exe
  try {
    await run('reg', ['delete', RUN_KEY, '/v', VALUE_NAME, '/f'], { allowFail: true });
  } catch (_) {
    /* 忽略 */
  }
  // 3) PowerShell
  try {
    await runPs(
      `Remove-ItemProperty -Path '${PS_KEY}' -Name '${VALUE_NAME}' -ErrorAction SilentlyContinue`
    );
  } catch (_) {
    /* 忽略 */
  }
  return true;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------------- 对外接口 ---------------- */
function getRealExePath() {
  // portable 版：electron-builder 注入的变量指向用户真正双击的 exe
  // （不能加 existsSync 校验：文件可能已被移动，但仍应记录当时的路径）
  const portable = process.env.PORTABLE_EXECUTABLE_FILE;
  if (portable) return portable;
  return process.execPath;
}

function quoteArg(s) {
  return /\s/.test(s) ? `"${s}"` : s;
}

/** 查询当前自启状态 */
async function getAutostart() {
  const exe = getRealExePath();

  // 1) Electron 原生读取（仅目录版可信；portable 版会指向临时路径，不可信）
  if (canUseNative()) {
    try {
      const s = electronApp.getLoginItemSettings();
      if (s && typeof s.openAtLogin === 'boolean') {
        return {
          enabled: s.openAtLogin,
          command: s.openAtLogin ? quoteArg(exe) : '',
          exePath: exe,
          runKey: RUN_KEY,
          backend: 'electron-native',
        };
      }
    } catch (_) {
      /* 继续降级 */
    }
  }

  // 2) 注册表直读
  const val = await readRunValue();
  return {
    enabled: !!val,
    command: val || '',
    exePath: exe,
    runKey: RUN_KEY,
    backend: 'registry',
  };
}

/** 开启自启 */
async function enableAutostart() {
  const exe = getRealExePath();
  const cmd = quoteArg(exe);
  await writeRunValue(cmd);
  return { enabled: true, command: cmd, exePath: exe };
}

/** 关闭自启 */
async function disableAutostart() {
  await deleteRunValue();
  return { enabled: false, command: '' };
}

/** 切换自启状态 */
async function toggleAutostart(force) {
  const cur = await getAutostart();
  const want = force === undefined ? !cur.enabled : !!force;
  if (want === cur.enabled) return cur;
  return want ? enableAutostart() : disableAutostart();
}

module.exports = {
  getAutostart,
  enableAutostart,
  disableAutostart,
  toggleAutostart,
  getRealExePath,
  RUN_KEY,
  VALUE_NAME,
};
