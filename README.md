# Ruijie IPv6 Monitor

锐捷 Reyee 系列路由器 IPv6 监测与自愈工具。定时检测 WAN 口 IPv6 / PD 前缀是否掉线，异常时自动执行「关闭 IPv6 → 等待 → 重新开启」完成自愈，并附带一个桌面监控面板（Electron）与命令行模式（Node.js）。

![界面截图](screenshot.png)

## 功能

- **定时监测**：周期性读取路由器 WAN 口 IPv6 状态（默认 6 小时一次，可配置）
- **自动自愈**：检测到 IPv6 掉线时，自动走配置通道重写 WAN 口 DHCPv6 设置，触发 PD 前缀重新下发
- **桌面面板**：状态灯、当前 IPv6 地址、PD 前缀展示，双击即可复制到剪贴板
- **手动控制**：一键开 / 关 IPv6，手动触发立即检测
- **开机自启**：面板内可开关（Portable 版走注册表，安装版走系统 API）
- **日志记录**：完整记录检测与自愈过程，日志文件按天滚动

## 原理

锐捷 Reyee 固件的管理 API 请求体经过 `AES-256-CBC` 加密（密钥由 MD5 EVP_KDF 派生）。本项目实现了该协议的加解密，通过两条通道操作路由器：

| 通道 | 接口 | 用途 |
| --- | --- | --- |
| 读状态 | `devSta.get` + `module: "ipinfo6"` | 读取 WAN 口 IPv6 地址与 PD 前缀 |
| 写配置 | `devConfig.get/set` + `module: "network6"` | 重写 WAN 口 DHCPv6 配置触发重新协商 |

## 使用

### 1. 配置

复制 `config.json`（或直接编辑）填入你的路由器信息：

```json
{
  "base": "http://192.168.1.1",
  "sn": "YOUR_DEVICE_SN",
  "password": "YOUR_ADMIN_PASSWORD",
  "offWaitMs": 20000,
  "pdWaitMs": 90000,
  "pollIntervalMs": 5000,
  "maxRepairAttempts": 2
}
```

| 字段 | 说明 |
| --- | --- |
| `base` | 路由器管理地址 |
| `sn` | 路由器 SN（机身标签 / 管理页可查） |
| `password` | 路由器管理密码 |
| `offWaitMs` | 关闭 IPv6 后等待时长（毫秒） |
| `pdWaitMs` | 重开后等待 PD 前缀下发时长（毫秒） |
| `pollIntervalMs` | CLI 模式轮询间隔（毫秒） |
| `maxRepairAttempts` | 单次检测最大自愈尝试次数 |

> Electron 面板默认读取 exe 同目录的 `config.json`；也可以在面板里直接填写（保存在应用数据目录）。

### 2. 运行

**桌面面板（推荐）**

```bash
npm install
npm start
```

**命令行模式（适合挂服务器 / 无桌面环境）**

```bash
node monitor.js
```

### 3. 打包 Windows exe

```bash
npm run build:portable   # 单文件便携版
npm run build:nsis       # 安装包
```

产物输出在 `dist/`。

## 项目结构

```
├── main.js            # Electron 主进程（托盘 / 定时器 / 窗口）
├── preload.js         # 渲染进程桥接
├── renderer.js        # 界面逻辑
├── index.html         # 面板界面
├── ruijie.js          # 锐捷 API 客户端（协议加解密 + 登录 + 读写）
├── ipv6-service.js    # 业务层（读状态 / 开关 / 自愈流程）
├── autostart.js       # 开机自启（三级降级策略）
├── monitor.js         # CLI 入口
└── config.json        # 配置文件（占位符，需自行填写）
```

## 排障案例与交接文档（2026-12-29 同步）

真实环境下的 IPv6 排障与修复记录，已脱敏（所有 IP、MAC、前缀、域名、凭据、管理路径均替换为占位符或 RFC 3849 文档前缀）：

| 文档 | 内容 |
|---|---|
| [`docs/EG105GW-IPv6-handoff.md`](docs/EG105GW-IPv6-handoff.md) | EG105GW 交接文档：开发者模式 SSH、IPv6 入站放行、重拨 hotplug 修复、DAD 抢答根因与 VLAN 隔离根治、持久化核实与回退方法 |
| [`docs/EG105GW-IPv6-verification-2026-12-29.md`](docs/EG105GW-IPv6-verification-2026-12-29.md) | 完整验证报告：抓包证据、变更清单、9 项逐项验证结果、重启复测命令与回滚 |

**核心结论**：部分 Reyee 设备自身会在 PPPoE 重拨后不把新 PD 前缀地址挂到 `br-lan`，导致 dnsmasq 继续发旧前缀；本工具通过管理 API 关/开 WAN IPv6 触发重新协商来缓解。而「客户端频繁无 IPv6」还可能是**同广播域内其他设备开启 ND 代理、抢答所有 IPv6 DAD NS**，使手机 SLAAC 地址 DAD 失败——这种情况只需把该设备二层隔离（独立 VLAN + 纯 IPv4 网段），给它分配或不分配 IPv6 都无效。

## 注意事项

- 仅在 **锐捷 Reyee OS** 固件上测试通过，其他型号 / 固件版本不保证可用
- 写配置会触发 WAN 口短暂重连，请勿在业务高峰期手动触发
- 请妥善保管 `config.json`，它包含你的路由器密码，**不要提交到公开仓库**（已加入 `.gitignore`）
- `docs/` 中的案例为脱敏记录，占位符（如 `<ROUTER_IP>`、`<ROGUE_MAC>`、`2001:db8:...`）需按实际环境替换

## License

[MIT](LICENSE)
