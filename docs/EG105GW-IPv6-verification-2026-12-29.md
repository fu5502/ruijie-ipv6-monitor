# 锐捷 EG105GW IPv6 排查与验证报告（2026-12-29）

- 验证日期：2026-12-29 12:39–13:13（GMT+8）
- 关联文档：`EG105GW-IPv6-handoff.md`（总览与历史背景）、`.local-credentials.md`（本地 SSH 凭据）
- 结论：**iPhone 17 Pro 连 WiFi 经常无 IPv6 已解决**。根因是局域网内华为移动路由器抢答所有 IPv6 DAD；通过 VLAN 234 二层隔离根治，并完成 RA 稳定性加固与持久化落盘核实。

---

## 1. 现场基线（动手前）

| 项 | 状态 |
|---|---|
| 本机（有线 PC，`<PC_IP>`） | IPv6 正常，前缀 `2001:db8:aaaa:bb00::/64`，默认网关 `<ROUTER_LLADDR>`，地址寿命约 19 分钟 |
| 路由器 `<ROUTER_IP>` | ping 通，TCP <SSH_PORT> 开放（开发者模式有效），uptime 23h19m |
| 受影响终端 | iPhone 17 Pro，MAC `<PHONE_MAC>`，IPv4 `<PHONE_IP>`，DHCPv6 租约 `2001:db8:aaaa:bb00::1002` |
| 日志异常 | `dnsmasq-dhcp: no address range available for DHCPv6 request via br-lan`（12-28 13:52–15:11 反复出现）；`netifd: Failed to assign requested subprefix of size 64 for lan` |
| 旧 hotplug 脚本 | `/etc/hotplug.d/iface/99-ipv6-ra-fix` 仍补挂 `${PREFIX}1/64`，交接文档中要求的 `::2` **从未落实** |

## 2. 根因定位（抓包实证）

华为移动路由器 `<ROGUE_IP>`，MAC `<ROGUE_MAC>`（OUI = Huawei Device Co., Ltd.），link-local `<ROGUE_LLADDR>`，插在锐捷**物理 LAN 口 3**（PC 在口 2，用 ARP 触发 + `swconfig` 端口 MIB 计数定位）。固件只有 DHCP，无 IPv6 设置项，但底层开启了 ND 代理 / IPv6 中继。

给 br-lan 加测试地址 `2001:db8:aaaa:bb00::5678` 时抓到：

```
:: > ff02::1:ff00:5678: ICMP6 neighbor solicitation, who has 2001:db8:aaaa:bb00::5678
<ROGUE_LLADDR> > ff02::1: ICMP6 neighbor advertisement,
    tgt is 2001:db8:aaaa:bb00::5678, Flags [none],
    destination link-address option: <ROGUE_MAC>
```

- 任意测试地址（`::2`、`::1234`、`::5678`）4 秒内全部 `tentative dadfailed`。这解释了 12-22 遗留的 `::1` DAD 冲突，并非单纯 `ip6hint` 问题。
- `ip -6 neigh` 中 iPhone 的 SLAAC EUI-64 地址 `2001:db8:aaaa:bb00:<PHONE_EUI64>` 被映射到华为设备 MAC，且该设备被标为 `router`。
- iOS 生成 SLAAC/临时地址做 DAD 时收到抢答 NA，判定地址冲突并弃用 → 连上 WiFi 后无 IPv6；有线 Windows PC 的既有地址未重新 DAD，所以看起来"只有手机有问题"。
- 抢答用 link-local 源地址，与是否给它分配全局 IPv6 无关；因此"不给它分配 IPv6"不能解决。
- 锐捷内核 3.3.8 无 `bridge-nf-call-ip6tables`、无 `ebtables` 模块，L2 桥接帧不经过 ip6tables，无法在桥上过滤该 NA。

## 3. 变更清单（全部先备份 `.bak-20261229`）

| 文件 | 改动 |
|---|---|
| `/etc/hotplug.d/iface/99-ipv6-ra-fix` | 补挂地址 `${PREFIX}1/64` → `${PREFIX}2/64`，检测条件同步改为 `${PREFIX}2/64` |
| `/etc/init.d/dnsmasq`（第 528 行） | `--ra-param=$ifname,0,7200` → `--ra-param=$ifname,30,7200`（interval=0 走 dnsmasq 默认 600s，实际每 450~600s 发一次 RA；改后 22.5~30s） |
| `/etc/config/network` | VLAN 233 `0t 1 2 3 4` → `0t 1 2 4`；新增 VLAN 234 `0t 3`；新增 `isolated` 接口（bridge、`eth0.234`、static `<ISO_GW>/24`） |
| `/etc/config/dhcp` | 新增 `config dhcp 'isolated'`：`ipaddr <ISO_GW>`、`netmask 255.255.255.0`、`start 100`、`limit 100`、`leasetime 12h`、`force 1`、`ra disabled`、`dhcpv6 disabled`（纯 IPv4） |
| `/etc/config/firewall` | 新增 zone `isolated`（input/output ACCEPT、forward REJECT、network `isolated`）+ forwarding `isolated → wan`（可上网，不能访问主 LAN） |

## 4. 验证结果

| 验证项 | 方法 / 证据 | 结果 |
|---|---|---|
| 二层和三层隔离 | `swconfig dev switch0 show`、`brctl showmacs br-lan`、`cat /tmp/dhcp.leases` | VLAN 233 `0t 1 2 4`、VLAN 234 `0t 3`；`br-lan` MAC 表无 `<ROGUE_MAC>`；华为设备拿到 `<ROGUE_NEW_IP>`，已不在主 LAN DHCPv6 租约中 |
| DAD 抢答消除 | br-lan 加 `2001:db8:aaaa:bb00::5678/64`，等 5 秒 + 抓 NS/NA | 地址保持 `scope global`，**无 `tentative`/`dadfailed`**；抓包中 DAD NS 无任何 NA 抢答 |
| 默认路由唯一性 | `ip -6 neigh show dev br-lan \| grep router` | 只剩锐捷 `<ROUTER_LLADDR>` |
| WiFi 未受影响 | `ls /sys/class/net/br-lan/brif/` | `ath0`、`ath1`、`eth0.233` 均在 br-lan |
| RA 周期与内容 | `tcpdump -ni br-lan 'icmp6 and ip6[40]==134'` 抓 35 秒 | `ra-param=br-lan,30,7200`；启动短周期约 10 秒、稳定 22.5~30 秒；`Flags [managed, other stateful]`，新前缀 `2001:db8:cccc:dd00::/64` valid/pref 1800s，旧前缀 pref=0 退役，RDNSS `2001:db8:cccc:dd00::2` |
| hotplug 补挂 `::2` | `logread \| grep ipv6-ra-fix`、`ip -6 addr show br-lan` | 13:07:40 重拨触发 `wan_v6 ifup prefix 2001:db8:cccc:dd00:: ensured on br-lan`；`::2/64 scope global` 有效（不再 dadfailed） |
| PC IPv6 刷新 | `netsh interface ipv6 show address` | 新前缀 SLAAC 地址 `2001:db8:cccc:dd00:...` 为首选，旧前缀进入弃用（pref 0） |
| 外部 IPv6 入站 | `curl.exe -6 https://ai.example.com:8443/` | 返回 302（Lucky DDNS 已自动跟新前缀，IPv6 入站通） |
| 隔离网段无 IPv6 | `ip -6 addr show br-isolated`、`grep isolated /var/etc/dnsmasq.conf` | 仅 link-local；dhcp 配置只有 `dhcp-range=set:isolated,<ISO_DHCP_START>,...`，无 RA/DHCPv6 |
| SSH 客户端 | Python `paramiko==3.4.0`（`diffie-hellman-group14-sha1` 加入 `_preferred_kex`、`ssh-rsa` 加入 `_preferred_keys`） | 登录正常；Windows 下 `sshpass` 无法向 OpenSSH 送密码，一直 `Permission denied` |

> 备注：`image.example.com:8443` 当时返回 502，属上游服务（7860）问题，非 IPv6 路由问题。

## 5. 持久化（固化）核实

| 改动 | `/overlay/` 上层文件核实 | 开机生效链 |
|---|---|---|
| VLAN 234 + `isolated` 接口 | `/overlay/etc/config/network`（1707 B） | `S20network` 应用 switch VLAN 与接口 |
| 纯 IPv4 DHCP 池 | `/overlay/etc/config/dhcp`（1107 B） | `S60dnsmasq` 生成 `/var/etc/dnsmasq.conf` |
| 隔离 zone 与转发 | `/overlay/etc/config/firewall`（2455 B） | `S45firewall` 加载 |
| RA 间隔 30 秒 | `/overlay/etc/init.d/dnsmasq`（21357 B） | `S60dnsmasq` 执行 |
| hotplug 补挂 `::2` | `/overlay/etc/hotplug.d/iface/99-ipv6-ra-fix`（702 B） | `wan_v6` ifup/ifupdate 触发 |
| 开发者模式 SSH | `/overlay/etc/rc.local`（226 B） | `S95done` 执行 `touch /tmp/develop_mode` + `dropbear start` |

- 分区：`/dev/mtdblock7` 为 jffs2 挂到 `/overlay`，`overlayfs:/overlay` 为根，断电/重启保留。
- 开机恢复脚本 `zzz_system_recovery_init` 仅在 `is_recoveryed=1`（系统恢复流程）或 `/etc/config/network` 丢失时触发 `firstboot`；正常启动不重置配置。
- 五份 `.bak-20261229` 备份同样在 overlay 中。
- **尚未做实际冷重启/断电验证**（按用户纪律未擅自重启设备）；上述为落盘机制核实。若后续重启，复测命令见第 6 节。
- **恢复出厂或刷固件会清空 overlay**，以上全部失效，禁止恢复出厂。

## 6. 重启后 / 故障复发复测清单

```sh
# 1) SSH 与持久化文件
cat /etc/rc.local
cat /etc/hotplug.d/iface/99-ipv6-ra-fix
grep "ra-param" /etc/init.d/dnsmasq

# 2) VLAN 隔离与华为设备位置
swconfig dev switch0 show | grep -E "vid|ports|pvid"
brctl showmacs br-lan | grep <ROGUE_MAC>   # 应为空
cat /tmp/dhcp.leases | grep <ROGUE_MAC>    # 应为 <ISO_IP>

# 3) RA 与前缀
ip -6 addr show br-lan
grep -E "ra-param|dhcp-range" /var/etc/dnsmasq.conf
logread | grep ipv6-ra-fix | tail -10

# 4) DAD 抢答复测（临时加测试地址，5 秒后删除）
ip -6 addr add 2001:db8:cccc:dd00::5678/64 dev br-lan
sleep 5
ip -6 addr show br-lan | grep 5678               # 不应有 tentative/dadfailed
ip -6 addr del 2001:db8:cccc:dd00::5678/64 dev br-lan
```

## 7. 回滚方法

如需把华为设备放回主 LAN（DAD 抢答会随之回来）：把 `network.switch0_vlan_233.ports` 改回 `0t 1 2 3 4`，删除 `switch0_vlan_234`、`network.isolated`、`dhcp.isolated`、`firewall.isolatednet`、`firewall.isolated_fwd`，`uci commit` 后 `/etc/init.d/network restart`。原始配置备份在 `/etc/config/*.bak-20261229`。
