'use strict';
/**
 * 锐捷主路由 IPv6 监测与自愈
 *
 * 背景：PPPoE 重新拨号后，运营商的 IPv6 PD（前缀委派）不一定第一时间下发，
 *       而路由器不会主动再要一次，导致 LAN 下所有设备拿不到 IPv6。
 *       解决：把 IPv6 关掉、等 20 秒、再打开，强制路由器重新发起 DHCPv6 协商。
 *
 * 用法：
 *   node monitor.js              # 正常巡检：检测 → 缺失则自愈
 *   node monitor.js --force      # 强制执行一次开关（忽略检测结果，用于验证链路）
 *   node monitor.js --check-only # 只检测不动作
 *
 * 退出码：0=正常(IPv6在/已修复)  1=检测缺失且修复失败  2=脚本自身异常
 */
const fs = require('fs');
const path = require('path');
const { Router } = require('./ruijie');

/**
 * 配置来自 config.json（不含任何真实凭据）。
 * 使用前请编辑 config.json 填入你的路由器地址、SN 与管理密码。
 */
function loadCfg() {
  let file = {};
  for (const f of [path.join(__dirname, 'config.json'), path.join(__dirname, '..', 'config.json')]) {
    try {
      if (fs.existsSync(f)) {
        file = JSON.parse(fs.readFileSync(f, 'utf8'));
        break;
      }
    } catch (_) {
      /* 忽略 */
    }
  }
  return Object.assign(
    {
      base: 'http://192.168.1.1',
      sn: '',
      password: '',
      // 关→开之间的等待时间（毫秒），给运营商 DHCPv6 服务器留出重新协商窗口
      offWaitMs: 20000,
      // 打开后等待 PD 下发的最长时间（毫秒）
      pdWaitMs: 90000,
      // PD 下发轮询间隔
      pollIntervalMs: 5000,
    },
    file,
    {
      // 日志目录
      logDir: path.join(__dirname, 'logs'),
      // 每日日志保留天数
      logKeepDays: 30,
      // 单次运行内，最多自愈重试次数（避免异常状态下反复开关）
      maxRepairAttempts: 2,
    }
  );
}

const CONFIG = loadCfg();

const argv = process.argv.slice(2);
const FORCE = argv.includes('--force');
const CHECK_ONLY = argv.includes('--check-only');

/* ---------------- 日志 ---------------- */
function ensureLogDir() {
  if (!fs.existsSync(CONFIG.logDir)) fs.mkdirSync(CONFIG.logDir, { recursive: true });
}

function log(level, msg) {
  const ts = new Date().toISOString().replace('T', ' ').slice(0, 19);
  const line = `[${ts}] [${level}] ${msg}`;
  console.log(line);
  try {
    ensureLogDir();
    const f = path.join(CONFIG.logDir, `ipv6-${new Date().toISOString().slice(0, 10)}.log`);
    fs.appendFileSync(f, line + '\n', 'utf8');
  } catch (e) {
    console.log(`[${ts}] [ERROR] 写日志失败: ${e.message}`);
  }
}

function cleanupOldLogs() {
  try {
    ensureLogDir();
    const cutoff = Date.now() - CONFIG.logKeepDays * 86400000;
    for (const f of fs.readdirSync(CONFIG.logDir)) {
      if (!f.startsWith('ipv6-') || !f.endsWith('.log')) continue;
      const p = path.join(CONFIG.logDir, f);
      if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p);
    }
  } catch (e) {
    log('WARN', `清理旧日志失败: ${e.message}`);
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------------- 核心：读取 IPv6 运行状态 ---------------- */
/**
 * 读取 WAN 侧 IPv6 PD 状态。
 * 返回 { ok, prefix, ip6, reason }
 *   ok=true  表示已拿到 PD（prefix 非空且有全局地址）
 */
async function readIpv6State(router) {
  const res = await router.sta('ipinfo6');
  if (res.code !== 0) {
    return { ok: false, reason: `ipinfo6 查询失败: ${JSON.stringify(res.error || res).slice(0, 200)}` };
  }
  const rows = Array.isArray(res.data) ? res.data : [];
  if (!rows.length) {
    return { ok: false, reason: 'ipinfo6 返回空（IPv6 未启用或 PD 未下发）' };
  }
  const wan6 = rows[0] && rows[0].wan_v6;
  if (!wan6) {
    return { ok: false, reason: 'ipinfo6 中无 wan_v6 节点（IPv6 未启用或 PD 未下发）' };
  }
  const prefix = (wan6.prefix || '').trim();
  const ip6 = (wan6.ip6 || '').trim();
  if (!prefix) {
    return { ok: false, reason: 'PD 前缀为空', wan6 };
  }
  if (!ip6) {
    return { ok: false, reason: 'WAN IPv6 地址为空', wan6 };
  }
  return { ok: true, prefix, ip6, wan6 };
}

/* ---------------- 核心：IPv6 开关 ---------------- */
/**
 * 关闭 IPv6：等价前端 UI 关闭分支 —— wan6=[] 且 lan=[]
 */
async function ipv6Off(router) {
  const cfg = await router.getConfig('network6');
  const payload = JSON.parse(JSON.stringify(cfg));
  // 前端 apiArr 会自动剥离这三个服务端字段
  delete payload.configId;
  delete payload.configTime;
  delete payload.currentTime;
  payload.lan = [];
  payload.wan6 = [];
  payload.lanNum = '0';
  payload.wan6Num = '0';

  const res = await router.set('network6', payload);
  if (res.code !== 0) {
    throw new Error(`关闭 IPv6 写入失败: ${JSON.stringify(res.error || res).slice(0, 200)}`);
  }
  return payload;
}

/**
 * 开启 IPv6：等价前端 UI 开启分支 —— wan6=[{ifname:"@wan",proto:"dhcpv6"}]
 * LAN 配置沿用关闭前的原值（保留用户已调好的 ra_management / dhcpv6Type 等）。
 */
async function ipv6On(router, savedLan) {
  const cfg = await router.getConfig('network6');
  const payload = JSON.parse(JSON.stringify(cfg));
  delete payload.configId;
  delete payload.configTime;
  delete payload.currentTime;

  const lan =
    Array.isArray(savedLan) && savedLan.length
      ? savedLan
      : [
          {
            dns: '',
            ip6hint: '0',
            dhcpv6: 'server',
            ip6class: '',
            ra_management: '1',
            ra: 'server',
            leasetime6: '30',
            ip6addr: '',
            ip6assign: '64',
            vlanid: '233',
            dhcpv6Type: 'DHCPv6+SLAAC',
          },
        ];

  payload.wan6 = [{ ifname: '@wan', proto: 'dhcpv6' }];
  payload.lan = lan;
  payload.wan6Num = '1';
  payload.lanNum = String(lan.length);

  const res = await router.set('network6', payload);
  if (res.code !== 0) {
    throw new Error(`开启 IPv6 写入失败: ${JSON.stringify(res.error || res).slice(0, 200)}`);
  }
  return payload;
}

/* ---------------- 核心：完整自愈流程 ---------------- */
async function repair(router, attempt) {
  log('WARN', `开始自愈（第 ${attempt}/${CONFIG.maxRepairAttempts} 次）`);

  // 1. 备份当前 LAN 配置，重开后要还原
  const cfg = await router.getConfig('network6');
  const savedLan = JSON.parse(JSON.stringify(cfg.lan || []));
  const savedPrefix = (await readIpv6State(router)).prefix || '';

  // 2. 关闭 IPv6
  log('INFO', '关闭 IPv6（wan6=[] lan=[]）…');
  await ipv6Off(router);
  log('INFO', 'IPv6 已关闭');

  // 3. 等待 20 秒
  log('INFO', `等待 ${CONFIG.offWaitMs / 1000} 秒后重新开启…`);
  await sleep(CONFIG.offWaitMs);

  // 4. 重新开启
  log('INFO', '开启 IPv6（wan6=[dhcpv6]）…');
  await ipv6On(router, savedLan);
  log('INFO', 'IPv6 已开启，等待 PD 下发…');

  // 5. 轮询等待 PD 重新下发
  const deadline = Date.now() + CONFIG.pdWaitMs;
  let last = null;
  while (Date.now() < deadline) {
    await sleep(CONFIG.pollIntervalMs);
    last = await readIpv6State(router);
    if (last.ok) {
      const changed = savedPrefix && last.prefix !== savedPrefix ? `（前缀已更新 ${savedPrefix} → ${last.prefix}）` : '';
      log('INFO', `PD 已重新下发: ${last.prefix} ${last.ip6}${changed}`);
      return { success: true, prefix: last.prefix, ip6: last.ip6 };
    }
    log('INFO', `等待 PD 下发中… (${last.reason})`);
  }

  log('ERROR', `等待 ${CONFIG.pdWaitMs / 1000} 秒仍未拿到 PD（${last ? last.reason : '未知'}）`);
  return { success: false, reason: last ? last.reason : '超时' };
}

/* ---------------- 主流程 ---------------- */
async function main() {
  cleanupOldLogs();
  log('INFO', `===== IPv6 巡检开始${FORCE ? '（强制模式）' : ''}${CHECK_ONLY ? '（仅检测）' : ''} =====`);

  if (!CONFIG.base || !CONFIG.sn || !CONFIG.password) {
    log('ERROR', '未配置路由器凭据，请编辑 config.json 填写 base / sn / password');
    return 2;
  }

  const router = new Router({
    base: CONFIG.base,
    sn: CONFIG.sn,
    password: CONFIG.password,
  });

  await router.login();
  log('INFO', `已登录 ${CONFIG.base} (SN ${CONFIG.sn})`);

  const before = await readIpv6State(router);
  log('INFO', `检测结果: ${before.ok ? 'IPv6 正常' : 'IPv6 缺失'} | prefix=${before.prefix || '无'} ip6=${before.ip6 || '无'} | ${before.reason || ''}`);

  if (before.ok && !FORCE) {
    log('INFO', 'IPv6 正常，无需处理，结束。');
    return 0;
  }

  if (CHECK_ONLY) {
    log('INFO', '--check-only 模式，不执行修复。');
    return before.ok ? 0 : 1;
  }

  let attempt = 0;
  let result = null;
  while (attempt < CONFIG.maxRepairAttempts) {
    attempt++;
    result = await repair(router, attempt);
    if (result.success) {
      log('INFO', `===== 自愈成功（第 ${attempt} 次尝试）=====`);
      return 0;
    }
    log('ERROR', `第 ${attempt} 次自愈失败: ${result.reason}`);
    if (attempt < CONFIG.maxRepairAttempts) {
      log('INFO', '再等待 30 秒后重试…');
      await sleep(30000);
    }
  }

  log('ERROR', '===== 自愈失败，已达最大重试次数 =====');
  return 1;
}

main()
  .then(code => {
    log('INFO', `脚本退出，退出码 ${code}`);
    process.exit(code);
  })
  .catch(err => {
    log('ERROR', `脚本异常: ${err && err.stack ? err.stack : err}`);
    process.exit(2);
  });
