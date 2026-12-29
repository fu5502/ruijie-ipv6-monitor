const $ = id => document.getElementById(id);
let busy = false;
let lastCheck = null;
let lastLocal = { addresses: [] };

function setLamp(cls, badgeText, badgeCls) {
  const l = $('lamp');
  l.className = 'lamp' + (cls ? ' ' + cls : '');
  const b = $('badge');
  b.className = 'badge' + (badgeCls ? ' ' + badgeCls : ' idle');
  b.textContent = badgeText;
  // 标题栏小圆点同步状态
  const dot = document.querySelector('.tb-dot');
  if (dot) {
    const map = { ok: '#22c55e', warn: '#f59e0b', bad: '#ef4444' };
    const c = map[cls] || '#9aa0a8';
    dot.style.background = c;
    dot.style.boxShadow = `0 0 0 3px ${c}28`;
  }
}

function setBusy(on, msg) {
  busy = on;
  document.querySelectorAll('.actions button').forEach(b => (b.disabled = on));
  $('status').classList.toggle('show', !!on);
  if (msg) $('statusText').textContent = msg;
  if (on) setLamp('warn', '处理中', 'warn');
}

function fmtDate(d) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
function fmtTime(d) {
  const p = n => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function fmtShort(d) {
  const p = n => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

function todayLabel(d) {
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return '今天 ' + fmtShort(d);
  return fmtDate(d) + ' ' + fmtShort(d);
}

/** IPv6 地址压缩显示：对齐参考图 —— 保留前 4 段 + ::尾段 */
function shortIp6(raw) {
  if (!raw) return '—';
  const addr = String(raw).split('/')[0];
  const parts = addr.split(':');
  if (parts.length <= 5) return addr;
  return parts.slice(0, 4).join(':') + '::' + (parts[parts.length - 1] || '1');
}

/** PD 前缀压缩显示：保留前 3 段 + 掩码 */
function shortPrefix(raw) {
  if (!raw) return '—';
  const p = String(raw).split('/');
  const parts = p[0].split(':');
  if (parts.length <= 4) return p.join('/');
  return parts.slice(0, 3).join(':') + '::/' + (p[1] || '');
}

/** 本机 IPv6：优先选与路由器 PD 前缀匹配的那个地址 */
function pickLocalIpv6(local, prefix) {
  if (!local || !local.addresses || !local.addresses.length) return '';
  const addrs = local.addresses.filter(a => !a.startsWith('fc') && !a.startsWith('fd') && !a.startsWith('fe80'));
  if (!addrs.length) return '';
  if (prefix) {
    // PD 前缀形如 2001:db8:1234:5600::/60 → 取前 3 段做匹配
    const head = String(prefix).split('/')[0].split(':').slice(0, 3).join(':');
    const hit = addrs.find(a => a.startsWith(head));
    if (hit) return hit;
  }
  return addrs[0];
}

function renderState(state, local) {
  if (!state) return;
  const ipEl = $('mIp6');
  ipEl.textContent = shortIp6(state.ip6);
  ipEl.title = (state.ip6 || '') + '（双击复制）';
  ipEl.dataset.full = state.ip6 ? String(state.ip6).split('/')[0] : '';

  const lcEl = $('mLocal');
  const localIp = pickLocalIpv6(local, state.prefix);
  lcEl.textContent = localIp ? shortIp6(localIp) : '未获取';
  lcEl.title = localIp ? localIp + '（双击复制）' : '本机未获取到 IPv6 地址';
  lcEl.dataset.full = localIp || '';

  const en = $('mEnabled');
  en.textContent = state.enabled ? '已开启' : '已关闭';
  en.className = 'v plain' + (state.enabled ? ' ok' : '');

  if (state.ok) {
    setLamp('ok', '正常', 'ok');
  } else {
    setLamp('bad', '异常', 'bad');
  }
}

function markCheck(time) {
  lastCheck = time || new Date();
  $('mLast').textContent = todayLabel(lastCheck);
}

async function loadStatus() {
  try {
    const r = await window.api.getStatus();
    if (r.config) {
      $('sub').textContent = r.config.base.replace(/^https?:\/\//, '') + ' · 每' + r.config.intervalHours + '小时巡检';
    }
    if (r.autostart) {
      renderAutostart(r.autostart);
    }
    if (r.ok) {
      lastLocal = r.local || lastLocal;
      renderState(r.state, lastLocal);
    } else {
      setLamp('bad', '异常', 'bad');
      $('mIp6').textContent = r.error || '无法连接';
      $('mLocal').textContent = '—';
    }
    loadLogs();
  } catch (e) {
    setLamp('bad', '异常', 'bad');
  }
}

function renderAutostart(a) {
  const sw = $('swAuto');
  if (!sw) return;
  sw.checked = !!a.enabled;
  $('autoHint').textContent = a.enabled ? '已开启' : '关闭';
  sw.title = a.command || '';
}

function esc(s) {
  return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

/** 双击复制到剪贴板（带回退方案） */
async function copyText(text, label) {
  if (!text || text === '—') return;
  const val = String(text);
  try {
    await navigator.clipboard.writeText(val);
  } catch (_) {
    // 剪贴板 API 在非安全上下文可能失败，用隐藏 textarea 回退
    try {
      const ta = document.createElement('textarea');
      ta.value = val;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    } catch (e) {
      flashTip('复制失败，请手动选择');
      return;
    }
  }
  flashTip('已复制' + label + '：' + val);
}

/** 底部提示条 */
let tipTimer = null;
function flashTip(msg) {
  let tip = document.getElementById('tip');
  if (!tip) {
    tip = document.createElement('div');
    tip.id = 'tip';
    tip.style.cssText =
      'position:fixed;left:50%;bottom:14px;transform:translateX(-50%);' +
      'background:#2b2f36;color:#fff;font-size:11.5px;padding:7px 13px;border-radius:8px;' +
      'max-width:90%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;' +
      'opacity:0;transition:opacity .2s;pointer-events:none;z-index:99;';
    document.body.appendChild(tip);
  }
  tip.textContent = msg;
  tip.style.opacity = '1';
  clearTimeout(tipTimer);
  tipTimer = setTimeout(() => (tip.style.opacity = '0'), 1800);
}

/** 剥离日志前缀 "[2026-12-07 10:36:12] [INFO] " → "2026-12-07 10:36:12 巡检完成，状态正常" */
function cleanLog(line) {
  const m = String(line).match(/^\[(\d{4}-\d{2}-\d{2} [\d:]+)\]\s*\[(\w+)\]\s*(.*)$/);
  if (m) return `${m[1]} ${m[3]}`;
  return String(line).replace(/^\[[^\]]+\]\s*/, '');
}

async function loadLogs() {
  try {
    const lines = await window.api.tailLog(50);
    const box = $('logs');
    if (!lines || !lines.length) {
      box.innerHTML = '';
      return;
    }
    box.innerHTML = lines
      .slice(-5)
      .map(l => '<div>' + esc(cleanLog(l)) + '</div>')
      .join('');
    box.scrollTop = box.scrollHeight;
  } catch (_) {}
}

// 开机自启开关
$('swAuto').addEventListener('change', async e => {
  const want = e.target.checked;
  const sw = $('swAuto');
  sw.disabled = true;
  const r = await window.api.setAutostart(want);
  sw.disabled = false;
  if (r && r.ok) {
    renderAutostart(r);
    flashTip(r.enabled ? '已开启开机自启' : '已关闭开机自启');
  } else {
    sw.checked = !want;
    $('autoHint').textContent = sw.checked ? '已开启' : '关闭';
    flashTip('设置失败：' + ((r && r.error) || '未知错误'));
  }
  loadLogs();
});

// 自定义标题栏按钮
$('tbMin').addEventListener('click', () => window.api.minimize());
$('tbClose').addEventListener('click', () => window.api.closeWindow());

// 双击 WAN IPv6 / 本机 IPv6 → 复制完整值
$('mIp6').addEventListener('dblclick', () => copyText($('mIp6').dataset.full, 'WAN IPv6'));
$('mLocal').addEventListener('dblclick', () => copyText($('mLocal').dataset.full, '本机 IPv6'));

$('btnCheck').onclick = async () => {
  setBusy(true, '正在检测…');
  const r = await window.api.check();
  setBusy(false);
  if (r.ok) {
    renderState(r.state, lastLocal);
    markCheck();
  } else {
    setLamp('bad', '异常', 'bad');
  }
  loadLogs();
};

$('btnOff').onclick = async () => {
  setBusy(true, '正在关闭 IPv6…');
  const r = await window.api.off();
  setBusy(false);
  if (r.ok) await loadStatus();
  else setLamp('bad', '异常', 'bad');
  loadLogs();
};

$('btnOn').onclick = async () => {
  setBusy(true, '正在开启 IPv6…');
  const r = await window.api.on();
  setBusy(false);
  if (r.ok) await loadStatus();
  else setLamp('bad', '异常', 'bad');
  loadLogs();
};

$('btnToggle').onclick = async () => {
  setBusy(true, '正在重置：关闭 IPv6，等待 20 秒后开启…');
  const r = await window.api.toggle();
  setBusy(false);
  if (r.ok) {
    markCheck();
    await loadStatus();
  } else {
    setLamp('bad', '异常', 'bad');
  }
  loadLogs();
};

window.api.onStatusUpdate(p => {
  if (p.type === 'progress') {
    setBusy(true, p.message);
  } else if (p.type === 'result' || p.type === 'check') {
    setBusy(false);
    if (p.state) renderState(p.state, lastLocal);
    markCheck();
    loadLogs();
  } else if (p.type === 'error') {
    setBusy(false);
    setLamp('bad', '异常', 'bad');
    loadLogs();
  }
});

(async () => {
  await loadStatus();
  markCheck();
  setInterval(() => {
    if (!busy) loadStatus();
  }, 30000);
})();
