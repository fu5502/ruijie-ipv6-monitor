'use strict';
/**
 * IPv6 核心业务逻辑（供 CLI 与 GUI 共用）
 *
 * 提供：
 *   readState()        读取 WAN 侧 IPv6 PD 状态
 *   ipv6Off()          关闭 IPv6
 *   ipv6On()           开启 IPv6
 *   toggle()           关→等待→开（带 PD 下发等待与重试）
 *   repairIfNeeded()   检测缺失则自愈
 */
const { Router } = require('./ruijie');
const path = require('path');
const fs = require('fs');

/**
 * 默认配置 —— 不含任何真实凭据。
 * base/sn/password 请在 config.json 中填写，或运行时传入。
 */
const DEFAULTS = {
  base: 'http://192.168.1.1',
  sn: '',
  password: '',
  offWaitMs: 20000,      // 关闭后到开启的间隔
  pdWaitMs: 90000,      // 开启后等待 PD 下发的上限
  pollIntervalMs: 5000, // PD 轮询间隔
  maxRepairAttempts: 2, // 单次调用内最大自愈尝试数
};

/** 读取本地 config.json（若存在），与默认值合并 */
function loadConfigFile() {
  const candidates = [
    path.join(__dirname, 'config.json'),
    path.join(__dirname, '..', 'config.json'),
  ];
  for (const f of candidates) {
    try {
      if (fs.existsSync(f)) {
        return JSON.parse(fs.readFileSync(f, 'utf8'));
      }
    } catch (_) {
      /* 忽略解析错误 */
    }
  }
  return {};
}

/** 校验凭据是否已配置 */
function assertConfigured(cfg) {
  if (!cfg.base) throw new Error('未配置路由器地址，请编辑 config.json 的 base 字段');
  if (!cfg.sn) throw new Error('未配置设备 SN，请编辑 config.json 的 sn 字段');
  if (!cfg.password) throw new Error('未配置管理密码，请编辑 config.json 的 password 字段');
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

class Ipv6Service {
  constructor(options = {}) {
    this.config = Object.assign({}, DEFAULTS, loadConfigFile(), options);
    this.router = null;
  }

  async ensureLogin() {
    if (this.router) return this.router;
    assertConfigured(this.config);
    const r = new Router({
      base: this.config.base,
      sn: this.config.sn,
      password: this.config.password,
    });
    await r.login();
    this.router = r;
    return r;
  }

  /** 读取 IPv6 运行状态 */
  async readState() {
    const router = await this.ensureLogin();
    const res = await router.sta('ipinfo6');
    if (res.code !== 0) {
      return {
        ok: false,
        reason: `ipinfo6 查询失败: ${JSON.stringify(res.error || res).slice(0, 200)}`,
        enabled: false,
        prefix: '',
        ip6: '',
      };
    }
    const rows = Array.isArray(res.data) ? res.data : [];
    const wan6 = rows[0] && rows[0].wan_v6;

    // 同时读配置，判断 IPv6 开关本身是否处于开启态
    let enabled = false;
    try {
      const cfg = await router.getConfig('network6');
      enabled = Array.isArray(cfg.wan6) && cfg.wan6.length > 0;
    } catch (_) {
      /* 配置读取失败不影响状态判定 */
    }

    if (!wan6) {
      return {
        ok: false,
        enabled,
        prefix: '',
        ip6: '',
        reason: enabled ? 'IPv6 已开启但 PD 未下发' : 'IPv6 未启用',
      };
    }
    const prefix = (wan6.prefix || '').trim();
    const ip6 = (wan6.ip6 || '').trim();
    if (!prefix || !ip6) {
      return {
        ok: false,
        enabled,
        prefix,
        ip6,
        reason: !prefix ? 'PD 前缀为空' : 'WAN IPv6 地址为空',
      };
    }
    return { ok: true, enabled, prefix, ip6, gateway6: wan6.gateway6 || '', dns6List: wan6.dns6List || '' };
  }

  /** 关闭 IPv6 */
  async ipv6Off() {
    const router = await this.ensureLogin();
    const cfg = await router.getConfig('network6');
    const payload = JSON.parse(JSON.stringify(cfg));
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

  /** 开启 IPv6（沿用传入的 LAN 配置） */
  async ipv6On(savedLan) {
    const router = await this.ensureLogin();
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

  /**
   * 关 → 等 20 秒 → 开 → 等待 PD 下发
   * onProgress 可用于 GUI 实时反馈
   */
  async toggle({ onProgress = () => {}, offWaitMs } = {}) {
    const wait = offWaitMs === undefined ? this.config.offWaitMs : offWaitMs;
    const router = await this.ensureLogin();

    const cfg = await router.getConfig('network6');
    const savedLan = JSON.parse(JSON.stringify(cfg.lan || []));

    onProgress({ phase: 'off', message: '正在关闭 IPv6…' });
    await this.ipv6Off();
    onProgress({ phase: 'off-done', message: 'IPv6 已关闭' });

    onProgress({ phase: 'waiting', message: `等待 ${Math.round(wait / 1000)} 秒后重新开启…` });
    await sleep(wait);

    onProgress({ phase: 'on', message: '正在开启 IPv6…' });
    await this.ipv6On(savedLan);
    onProgress({ phase: 'on-done', message: 'IPv6 已开启，等待运营商下发前缀…' });

    const deadline = Date.now() + this.config.pdWaitMs;
    let last = null;
    while (Date.now() < deadline) {
      await sleep(this.config.pollIntervalMs);
      last = await this.readState();
      if (last.ok) {
        onProgress({ phase: 'done', message: `前缀已下发：${last.prefix}`, prefix: last.prefix, ip6: last.ip6 });
        return { success: true, prefix: last.prefix, ip6: last.ip6 };
      }
      onProgress({ phase: 'waiting-pd', message: `等待前缀下发…（${last.reason}）` });
    }
    onProgress({ phase: 'failed', message: '等待超时，运营商未下发前缀' });
    return { success: false, reason: last ? last.reason : '超时' };
  }

  /** 检测缺失则自愈；正常则不动作 */
  async repairIfNeeded({ onProgress = () => {} } = {}) {
    const state = await this.readState();
    if (state.ok) return { repaired: false, state };
    onProgress({ phase: 'detected-missing', message: `检测到 IPv6 缺失：${state.reason}` });
    const result = await this.toggle({ onProgress });
    return { repaired: result.success, state, result };
  }
}

module.exports = { Ipv6Service, DEFAULTS, loadConfigFile, assertConfigured, sleep };
