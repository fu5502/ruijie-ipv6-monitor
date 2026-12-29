# 锐捷 EG105GW IPv6 交接文档

交接日期：2026-12-29
原处理日期：2026-12-22
当前状态：**已解决（2026-12-29 13:10）**。根因是局域网内华为移动路由器抢答 IPv6 DAD，已通过 VLAN 二层隔离彻底消除，见第 3 节。
详细抓包证据、逐项验证结果与重启复测清单见同目录 `EG105GW-IPv6-verification-2026-12-29.md`。

---

## 1. 设备与网络背景

- 设备：锐捷 EG105GW，用户自己的设备，放在**公司网络**。ReyeeOS 1.55.1915（在线检测已是最新），后台 http://<ROUTER_IP>/
- **勿混淆**：官网/搜索结果里的 `RG-EG105GW(T)` 系列（ReyeeOS 2.x，如 2.420）是另一条产品线，不适用于本机 EG105GW；本机无原厂固件可升级，也没有 OpenWrt/ImmortalWrt 现成固件。emtips 的刷机教程只覆盖联发科 MT798X 机型（X30E/X60/EW6000/BE72 等），与本机高通 QCA9563 + QCA9886（16M Flash）平台完全不同，**不可刷，必变砖**。
- 公司宽带：电信 PPPoE，WAN IPv4 为 CGNAT（无公网 IPv4，所以才走 IPv6 入站）。家里是联通宽带，两套网络不要混。
- 硬件：QCA9563 + QCA9886，16M Flash + 128M 内存。OpenWrt/ImmortalWrt 无现成固件，**不刷机**。
- 公司电脑：局域网 <PC_IP>，跑 AI 工作站（18000 控制台、7860 生图、10100 本地推理）。
- 域名 example.com 绑公司电脑 IPv6：Lucky DDNS 同步 `@` 与 `*` 两条 AAAA（代理关、TTL 300）；ai.example.com:8443 → 127.0.0.1:18000，image.example.com:8443 → 127.0.0.1:7860；Let's Encrypt 泛域名证书至 2027-03-22，Lucky 自动续期。
- Lucky 在公司电脑 <APP_DIR>\，后台 http://127.0.0.1:16601/<ADMIN_PATH>/，规则监听地址留空、仅 IPv6。

## 2. 2026-12-22 已做完的三件事

### 2.1 开发者模式 SSH（后台本来没有 SSH 开关）

- 开启方法：后台 → 系统管理 → 系统升级 → 本地升级页，连点"当前版本"后的版本号 5 次，弹窗确认。dropbear 监听 TCP <SSH_PORT>，root 登录，密码由设备序列号经固定 MD5 算法推导（方法来自 GitHub huajiao1998/ruijie-reyee-ssh；SN 与密码不在本文档记录，问用户本人）。
- SSH 命令（需旧算法参数）：
  ```
  ssh -o HostKeyAlgorithms=+ssh-rsa -o KexAlgorithms=+diffie-hellman-group14-sha1 -p <SSH_PORT> root@<ROUTER_IP>
  ```
- 开发者模式重启自动关闭，门槛是 /etc/init.d/dropbear 检查 /tmp/develop_mode 是否存在。已写持久化：/etc/rc.local 在 exit 0 前加 `touch /tmp/develop_mode` + `/etc/init.d/dropbear start`。**注意：从未做过重启验证**，如果路由器重启过，先确认 SSH 还能不能连，不能连就按上面方法重新开开发者模式。
- SSH 凭据已由用户记录在同目录 `.local-credentials.md`（仅本地，勿外传、勿同步到云端记忆）。

### 2.2 IPv6 入站放行（外部访问公司电脑）

- 当时现象：外部 ping 公司电脑 IPv6 通，TCP 入站全部 ECONNREFUSED。Windows 防火墙三配置文件全关，不是元凶。
- 根因：路由器 ip6tables FORWARD 策略 DROP，zone_wan_forward 只放行 ICMPv6，其余 REJECT。后台没有 IPv6 防火墙/NAT66 界面，端口映射只支持 IPv4。
- 修复：uci 写持久规则 Allow-IPv6-8443（src=wan、dest=lan、proto=tcp、family=ipv6、target=ACCEPT、dest_port=8443 单端口一条），commit + reload 后生效，重启不丢。外部实测 ai.example.com:8443 返回 200。
- **大坑**：`uci delete firewall.@rule[0]` 删的不是 `uci show` 显示的 @rule[0]，匿名编号与实际段错位，12-22 曾因此误删系统 dhcp、ping 两条规则（已按原文恢复）。删配置时先看 /etc/config/firewall 原文、按命名段精确删，一步一停等输出，不要把检查和删除写在同一命令块里让用户整块粘贴。

### 2.3 重拨号后客户端拿不到 IPv6（12-29 已确认脚本落实并实测生效）

- 当时现象：PPPoE 重拨后客户端经常无 IPv6，要手动重启 IPv6 多次才恢复。
- 根因：设备没有 odhcpd，RA（路由通告）由 dnsmasq 发（dhcp-range constructor:br-lan、enable-ra、quiet-ra）。重拨后 netifd 拿到新 PD 前缀并分给 lan（ubus network.interface.lan 的 ipv6-prefix-assignment 有新 /64），但不把新地址挂到 br-lan（日志 `Failed to assign requested subprefix of size 64 for lan`），dnsmasq 继续发旧前缀，客户端就拿不到新地址。
- 修复：新增 hotplug 脚本 /etc/hotplug.d/iface/99-ipv6-ra-fix（702 字节、可执行）：wan_v6 ifup/ifupdate 时轮询 lan 的 ipv6-prefix-assignment（设备无 jsonfilter，用 sed 解析 ubus 输出），把前缀的 ::2/64 补挂到 br-lan（::1 有 DAD 冲突 dadfailed，不要用），再重启 dnsmasq，logger 标签 `ipv6-ra-fix`。
- 当时验证：手动 ifdown/ifup wan_v6 模拟重拨复现故障，补挂 + 重启 dnsmasq 后客户端拿到新前缀地址，Lucky DDNS 自动跟新，外部 8443 复测 200。
- **历史未确认项已落实（2026-12-29）**：核对脚本发现当时仍是 `::1`，已在 12-29 改为 `::2` 并实测生效（见第 3 节）。12-22 看到的 `::1` DAD 冲突，事后查明真正根源是华为移动路由器的 ND 代理抢答所有 DAD，不是单纯 `ip6hint` 配置问题。
- 前缀每次重拨都会变；hotplug 脚本与 rc.local 都在 jffs2 overlay，恢复出厂/刷固件会丢。

## 3. 2026-12-29 根因定位与根治（iPhone 17 Pro 无 IPv6）

**真正根因：局域网里一台华为设备（`<ROGUE_IP>`，MAC `<ROGUE_MAC>`，link-local `<ROGUE_LLADDR>`，OUI = Huawei Device Co., Ltd.）开启了 ND 代理 / IPv6 中继，对局域网内所有 IPv6 DAD 邻居请求一律抢答 NA。**

抓包实证（br-lan）：
```
:: > ff02::1:ff00:5678: ICMP6 neighbor solicitation, who has 2001:db8:aaaa:bb00::5678
<ROGUE_LLADDR> > ff02::1: ICMP6 neighbor advertisement,
    tgt is 2001:db8:aaaa:bb00::5678, Flags [none],
    destination link-address option: <ROGUE_MAC>
```
- 给 br-lan 加任意测试地址（`::2`、`::1234`、`::5678`）全都在 4 秒内 `tentative dadfailed`；这解释了 12-22 遗留的 `::1` DAD 冲突，不是单纯 `ip6hint` 的问题。
- `ip -6 neigh` 中 iPhone 17 Pro 的 SLAAC EUI-64 地址 `2001:db8:aaaa:bb00:<PHONE_EUI64>` 被映射到华为设备的 MAC `<ROGUE_MAC>`，且该设备被标为 `router`。
- iPhone 17 Pro：`<PHONE_MAC>`，IPv4 `<PHONE_IP>`，DHCPv6 租约 `2001:db8:aaaa:bb00::1002`。iOS 的 SLAAC/临时地址做 DAD 收到这条抢答就判定冲突并弃用地址 → 连上 WiFi 后经常没有 IPv6。有线 Windows PC 的既有地址没受影响，所以看起来"只有手机有问题"。
- 路由器侧无法用 ip6tables 拦截：内核无 `bridge-nf-call-ip6tables`，且无 `ebtables`，L2 桥接帧不经过 ip6tables。

**已完成的路由器侧加固（已备份，不解决 DAD 抢答，但提高 RA 稳定性）：**

1. `/etc/hotplug.d/iface/99-ipv6-ra-fix`：补挂地址 `${PREFIX}1/64` → `${PREFIX}2/64`（备份 `99-ipv6-ra-fix.bak-20261229`）。完成交接文档中未落实的修改；但在华为设备 ND 代理未关闭前，`::2` 同样会 dadfailed，暂不手动补挂到 br-lan。
2. `/etc/init.d/dnsmasq` 第 528 行：`--ra-param=$ifname,0,7200` → `--ra-param=$ifname,30,7200`（备份 `dnsmasq.bak-20261229`）。原来 interval=0 走 dnsmasq 默认 600 秒（实际每 450~600 秒发一次 RA），手机 RS/RA 丢一次要等近 10 分钟；改为 30 秒后抓包确认启动短周期约每 10 秒发 RA，稳定期 22.5~30 秒。RA 内容：`Flags [managed, other stateful]`、prefix `2001:db8:aaaa:bb00::/64`（valid/pref 1800s）、RDNSS `2001:db8:aaaa:bb00::1`。

**根治方案（已实施并验证）**：用户确认该华为移动路由器对 IPv6 无需求、固件只有 DHCP 无 IPv6 开关。因此不改华为设备，改为在锐捷侧把它从主 LAN 广播域二层隔离：

- 定位：华为移动路由器插在锐捷 **物理 LAN 口 3**（PC 在口 2；用 ARP 触发 + swconfig MIB 计数定位）。
- `/etc/config/network`：VLAN 233 改为 `0t 1 2 4`，新增 VLAN 234 `0t 3`；新增 `config interface 'isolated'`（bridge、`eth0.234`、static `<ISO_GW>/24`）。
- `/etc/config/dhcp`：新增 `config dhcp 'isolated'`，`ipaddr <ISO_GW>`、`netmask 255.255.255.0`、`start 100`、`limit 100`、`leasetime 12h`、`force 1`、`ra disabled`、`dhcpv6 disabled`（**纯 IPv4，不给它任何 IPv6 分配**）。
- `/etc/config/firewall`：新增 zone `isolated`（input/output ACCEPT、forward REJECT、network `isolated`）+ forwarding `isolated → wan`（能上网，但不能访问主 LAN）。
- 三份配置均备份为 `.bak-20261229`。
- 应用后验证：华为设备拿到 `<ROGUE_NEW_IP>`，已从 `br-lan` 的 MAC 表与主 LAN DHCPv6 租约中消失；`br-lan` 上测试地址 `::5678` 通过 DAD（无 `dadfailed`），抓包确认无 NA 抢答；`ip -6 neigh` 里 `router` 只剩锐捷自己；WiFi `ath0/ath1` 仍在 `br-lan`；`ra-param=br-lan,30,7200`、RA 每 10~30 秒正常发出。
- 顺带：`/etc/init.d/network restart` 触发了一次 PPPoE 重拨，前缀变为 `2001:db8:cccc:dd00::/64`，hotplug 脚本 `99-ipv6-ra-fix` 成功补挂 `::2`（RA 的 RDNSS 已是 `2001:db8:cccc:dd00::2`），旧前缀在 RA 中 pref=0 正常退役；外部 `ai.example.com:8443` IPv6 返回 302。

### 3.1 持久化（固化）核实

- 所有改动均落在 `/dev/mtdblock7`（jffs2 → `/overlay`），断电/重启保留：`/overlay/etc/config/network`、`dhcp`、`firewall`、`/overlay/etc/init.d/dnsmasq`、`/overlay/etc/hotplug.d/iface/99-ipv6-ra-fix`、`/overlay/etc/rc.local`。
- 开机自启链完整：`S20network`、`S45firewall`、`S60dnsmasq`、`S95done`（执行 rc.local 恢复 `/tmp/develop_mode` 与 dropbear）。
- 正常启动不会触发 `firstboot`；仅 `is_recoveryed=1` 或 `/etc/config/network` 丢失时 `zzz_system_recovery_init` 才恢复出厂。
- **未做实际冷重启/断电验证**（用户纪律：不擅自重启设备）；重启后按验证报告第 6 节清单复测。
- **恢复出厂或刷固件会清空 overlay**，上述全部失效，禁止恢复出厂。
- **固件升级（sysupgrade / rg-upgrade）的保留行为（2026-12-29 实测 `sysupgrade -l`）**：
  - 保留：`/etc/config/network`、`dhcp`、`firewall`（通过 `opkg list-changed-conffiles` 备份恢复），即 VLAN 234 隔离、纯 IPv4 池、防火墙规则不丢。
  - 保留：已将 `/etc/hotplug.d/iface/99-ipv6-ra-fix` 写入 `/etc/sysupgrade.conf`（备份 `sysupgrade.conf.bak-20261229`），`sysupgrade -l` 已从 79 项变为 81 项并包含该脚本。
  - **会丢**：`/etc/init.d/dnsmasq`（RA 30 秒改动回退为默认 450~600 秒，需重新执行一行 sed）；`/etc/rc.local`（`sysupgrade` 的 `add_uci_conffiles` 用 `grep -vE` 硬性排除 `rc.local`，写进 sysupgrade.conf 也无效）→ 升级后开发者模式 SSH 重启会关闭，需重新连点版本号开启并重写 rc.local。

### 3.2 回退与操作注意

- 如需把华为设备放回主 LAN：把 `switch0_vlan_233.ports` 改回 `0t 1 2 3 4`、删除 `switch0_vlan_234` / `network.isolated` / `dhcp.isolated` / `firewall.isolatednet` / `firewall.isolated_fwd` 后重启 network，但 DAD 抢答会随之回来。原始配置备份在 `/etc/config/*.bak-20261229`。
- **Windows 环境注意**：本机 `sshpass` 无法把密码传给 Windows OpenSSH，会一直 `Permission denied`；用 Python `paramiko==3.4.0`（需把 `diffie-hellman-group14-sha1` 加入 `_preferred_kex`、`ssh-rsa` 加入 `_preferred_keys`）登录正常。凭据只存本地私有文件，未同步。

## 4. 历史排查清单（2026-12-29 已结案，仅作参考）

用户 2026-12-29 报告：移动端（手机等无线设备）经常没有 IPv6。细节待接手方先问清/实测：

- 是只有移动端没有、电脑（有线/无线）正常？还是所有客户端都时有时无？
- "没有 IPv6"具体表现：完全拿不到 IPv6 地址，还是有地址但不通（有旧前缀残留）？
- 发生时机：路由器重启后？PPPoE 重拨后？还是用着用着自己掉？手机切 WiFi/息屏唤醒后？
- 恢复方式：开关 WiFi 能恢复？重启路由器能恢复？等一会儿自己恢复？

### 排查方向（按可能性排序）

1. **hotplug 脚本是否还在、是否改成 ::2**：`cat /etc/hotplug.d/iface/99-ipv6-ra-fix`，确认补挂地址是 ::2 且脚本可执行；`logread | grep ipv6-ra-fix` 看最近重拨时脚本有没有触发、有没有报错。如果路由器重启过，确认 rc.local 持久化生效、脚本还在 overlay 里。
2. **RA 是否正常发出**：故障时在路由器上 `ip -6 addr show br-lan` 看 br-lan 上有没有当前前缀地址；`ps | grep dnsmasq` 确认 dnsmasq 在跑；`cat /tmp/etc/dnsmasq.conf*`（或实际生成的配置）看 enable-ra、dhcp-range 是否还在。dnsmasq 的 RA 只有在 br-lan 上有对应前缀地址时才发得对。
3. **前缀是否又变了但没跟上**：`ubus call network.interface.lan status` 看 ipv6-prefix-assignment 与 br-lan 实际地址是否一致；`ubus call network.interface.wan_v6 status` 看 wan_v6 状态、PD 前缀、uptime，判断是不是频繁重拨（电信侧掉线/会话超时）导致前缀老变、脚本轮询没赶上或触发条件没覆盖（如 ifupdate 事件没触发、或重拨发生在脚本轮询窗口外）。
4. **移动端特有因素**：如果电脑正常、只有手机没有，查无线侧：RA 是否被无线驱动/组播转单播处理吞掉；手机是否开了随机 MAC/省电导致 RA 接收异常；双频合一/漫游时是否丢 RA。可以对比：同一时间电脑和手机各自的 IPv6 地址与默认路由。
5. **旧前缀残留**：手机上有地址但不通时，看地址前缀是不是旧的（重拨前的前缀）。dnsmasq 发 RA 时旧前缀的 preferred lifetime 没清零，手机会抱着旧地址不放。可考虑在脚本里重启 dnsmasq 前后处理旧地址，或缩短 RA 有效期。

## 5. 动手纪律（用户明确要求过的）

- 排查先取日志原文再下结论，不要猜。
- 破坏性命令不许检查+删除同块粘贴；删配置先看原文、按命名段精确删、一步一停。
- 改脚本/配置前先备份原文件（如 cp xxx xxx.bak-日期）。
- 给用户跑的命令要可直接粘贴、一步一验，交代确切位置和步骤，不要让他猜。
- 不要刷机，不要恢复出厂（会丢 hotplug 脚本、rc.local 持久化和 uci 放行规则）。
- 10100 端口不要做公网反代（用户 2026-12-23 明确否决）。

## 6. 相关资料

- 本次验证报告：`EG105GW-IPv6-verification-2026-12-29.md`（抓包证据、变更清单、逐项验证、持久化核实、重启复测命令与回滚）
- 本地 SSH 凭据：`.local-credentials.md`（仅本地，勿外传、勿同步云端记忆）
- 云端记忆库 agent-knowledge：《锐捷 EG105GW 开发者模式 SSH、IPv6 入站放行与重拨号修复》memory://note/ruijie-eg105gw-ssh-ipv6-fix
- 开发者模式方法来源：GitHub huajiao1998/ruijie-reyee-ssh
