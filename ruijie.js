'use strict';
/**
 * 锐捷 Reyee (EG105GW) 路由器 API 客户端
 *
 * 逆向自前端 /cgi-bin/luci 资源：
 *   登录   POST /cgi-bin/luci/api/auth
 *          body: {method:"login", params:{password:<GibberishAES(pw,key)>, username:"admin", time, encry:true, limit:""}}
 *          密码加密 = OpenSSL EVP_BytesToKey(MD5) + AES-256-CBC，key 由登录页固定 blob 以 "eweb" 派生
 *   命令   POST /cgi-bin/luci/api/cmd?auth=<sid>
 *          body: {method:"cmdArr", params:{device:"pc", params:[{method, params}]}}
 *          header: Cookie: <SN>=<sid>
 *
 * 注意：devConfig.set 的响应体带 "firewall restart" 前缀（伪 JSON），
 *      真正的 JSON 嵌在末尾，解析时必须做兜底提取。
 */
const crypto = require('crypto');
const http = require('http');

const DEFAULT_BASE = 'http://192.168.1.1';
const DEFAULT_SN = '';

/* ---------- GibberishAES / OpenSSL EVP_BytesToKey ---------- */
function evpBytesToKey(password, salt, keyLen = 32, ivLen = 16) {
  const pw = Buffer.from(password, 'utf8');
  let prev = Buffer.alloc(0);
  let out = Buffer.alloc(0);
  while (out.length < keyLen + ivLen) {
    prev = crypto.createHash('md5').update(Buffer.concat([prev, pw, salt])).digest();
    out = Buffer.concat([out, prev]);
  }
  return { key: out.slice(0, keyLen), iv: out.slice(keyLen, keyLen + ivLen) };
}

function aesDecrypt(b64, passphrase) {
  const raw = Buffer.from(b64, 'base64');
  const salt = raw.slice(8, 16);
  const { key, iv } = evpBytesToKey(passphrase, salt);
  const d = crypto.createDecipheriv('aes-256-cbc', key, iv);
  return Buffer.concat([d.update(raw.slice(16)), d.final()]).toString('utf8');
}

function aesEncrypt(plain, passphrase) {
  const salt = crypto.randomBytes(8);
  const { key, iv } = evpBytesToKey(passphrase, salt);
  const c = crypto.createCipheriv('aes-256-cbc', key, iv);
  const ct = Buffer.concat([c.update(Buffer.from(plain, 'utf8')), c.final()]);
  return Buffer.concat([Buffer.from('Salted__'), salt, ct]).toString('base64');
}

/* ---------- HTTP ---------- */
function httpRequest(base, method, path, { body, headers, timeout = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, base);
    const payload = body ? Buffer.from(body) : null;
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port || 80,
        path: url.pathname + url.search,
        method,
        headers: Object.assign(
          { 'User-Agent': 'Mozilla/5.0', Accept: '*/*' },
          headers || {},
          payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}
        ),
      },
      res => {
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', c => (buf += c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: buf }));
      }
    );
    req.on('error', reject);
    req.setTimeout(timeout, () => req.destroy(new Error(`请求超时 ${timeout}ms: ${path}`)));
    if (payload) req.write(payload);
    req.end();
  });
}

/**
 * 从响应体中提取 JSON。
 * devConfig.set 会返回 "firewall restart\r\nStatus: 200 OK\r\n...\r\n\r\n{...}"，
 * 直接 JSON.parse 会失败，需从后往前找第一个合法的 JSON 对象。
 */
function extractJson(text) {
  if (!text) return null;
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch (_) {
    /* 继续尝试 */
  }
  for (let i = trimmed.length - 1; i >= 0; i--) {
    if (trimmed[i] !== '{') continue;
    try {
      return JSON.parse(trimmed.slice(i));
    } catch (_) {
      /* 继续往前找 */
    }
  }
  return null;
}

class Router {
  constructor(opts = {}) {
    this.base = opts.base || DEFAULT_BASE;
    this.sn = opts.sn || DEFAULT_SN;
    this.password = opts.password;
    this.sid = null;
    this.cookie = null;
    this.timeout = opts.timeout || 30000;
  }

  async login() {
    const page = await httpRequest(
      this.base,
      'GET',
      `/cgi-bin/luci/?stamp=${Math.floor(Date.now() / 1000)}`,
      { timeout: this.timeout }
    );
    const m = page.body.match(/U2FsdGVkX1[A-Za-z0-9+/=]{20,80}/);
    if (!m) throw new Error('登录页未找到 key blob（固件结构可能已变）');
    const key = aesDecrypt(m[0], 'eweb');

    const body = JSON.stringify({
      method: 'login',
      params: {
        password: aesEncrypt(this.password, key),
        username: 'admin',
        time: String(Math.floor(Date.now() / 1000)),
        encry: true,
        limit: '',
      },
    });
    const resp = await httpRequest(this.base, 'POST', '/cgi-bin/luci/api/auth', {
      body,
      timeout: this.timeout,
    });
    const j = extractJson(resp.body);
    if (!j) throw new Error('登录响应无法解析: ' + resp.body.slice(0, 200));
    if (j.code !== 0) {
      throw new Error('登录失败 code=' + j.code + ' ' + JSON.stringify(j.error || j).slice(0, 200));
    }

    const setCookie = (resp.headers['set-cookie'] || []).join(';');
    const sid =
      (setCookie.match(/[0-9a-f]{32}/) || [])[0] ||
      (resp.body.match(/[0-9a-f]{32}/) || [])[0] ||
      null;
    if (!sid) throw new Error('登录成功但未取到 sid: ' + resp.body.slice(0, 200));

    this.sid = sid;
    this.cookie = `${this.sn}=${sid}`;
    return j;
  }

  async cmd(method, params, { timeout } = {}) {
    const payload = {
      method: 'cmdArr',
      params: { device: 'pc', params: [{ method, params }] },
    };
    const res = await httpRequest(this.base, 'POST', `/cgi-bin/luci/api/cmd?auth=${this.sid}`, {
      body: JSON.stringify(payload),
      headers: { Cookie: this.cookie },
      timeout: timeout || this.timeout,
    });
    const j = extractJson(res.body);
    if (j) return j;
    return { code: -1, error: { message: '响应无法解析', raw: res.body.slice(0, 400) } };
  }

  /** devConfig.get — 读取配置模块 */
  get(module) {
    return this.cmd('devConfig.get', { module });
  }

  /** devConfig.set — 写入配置模块（响应可能是伪 JSON，已在 extractJson 兜底） */
  set(module, data, { async: async_ = false } = {}) {
    const params = { module, data };
    if (async_) params.async = true;
    return this.cmd('devConfig.set', params);
  }

  /** devSta.get — 读取运行状态模块 */
  sta(module, data) {
    return this.cmd('devSta.get', data === undefined ? { module } : { module, data });
  }

  /**
   * 取配置对象的第一个元素（锐捷 devConfig.get 返回 data:[{...}]）。
   * 深拷贝，修改不影响原对象。
   */
  async getConfig(module) {
    const res = await this.get(module);
    if (res.code !== 0) {
      throw new Error(`读取 ${module} 失败: ${JSON.stringify(res.error || res).slice(0, 200)}`);
    }
    const cfg = Array.isArray(res.data) ? res.data[0] : res.data;
    if (!cfg) throw new Error(`读取 ${module} 返回空`);
    return JSON.parse(JSON.stringify(cfg));
  }
}

module.exports = {
  Router,
  aesDecrypt,
  aesEncrypt,
  evpBytesToKey,
  extractJson,
  httpRequest,
  DEFAULT_BASE,
  DEFAULT_SN,
};
