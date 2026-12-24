# ai-2b2t

给 DeepSeek Harness（DSH）用的 **2b2t.xin 无头 Minecraft 机器人**：AI 通过 DSH 插件调用 MCC（Minecraft Console Client），PC runner 负责实际进程/账号/寻路，云端 hub 负责跨设备共享状态和转发。

不启动图形客户端，不做屏幕自动化；AI 通过 `ai2b2t_*` 工具直接操作。

> 只在你明确要求时启动机器人。仓库不包含任何真实服务器密码、账号、token、基地坐标或地标数据；部署前请填入你自己的配置。

## 版本 v0.9.0-baritone-port

本版本把 Baritone 1.21.11 的源码接入仓库，并开始做独立于 MCC 寻路的 C# 移植：

- `vendor/baritone-1.21.11.tar.gz`：Baritone 1.21.11 原始源码归档（MeteorDevelopment/baritone，commit `048a403d`，LGPL-3.0；解压后见 `vendor/baritone/`，见 `THIRD_PARTY_NOTICES.md`）。
- `baritone-port/`：逐类移植的 C# 版本；已移植 goals、PathNode/BinaryHeapOpenSet、BlockState/CalculationContext/MovementHelper、MovementTraverse/Ascend/Descend/Fall/Downward/Pillar 的 cost、Path/CutoffPath、AbstractNodeCostSearch、AStarPathFinder，以及合成世界的 A* 测试。
- MCC 侧新增 `MccBaritoneWorld` 适配和 MCP 工具：
  - `mcc_baritone_plan`：用移植的 Baritone A* 在实时世界规划并返回路径；
  - `mcc_baritone_execute`：临时执行器（非原版 `PathExecutor`，后续替换）。
- 当前状态：A* 已在实时世界找到传送门路径（`SUCCESS_TO_GOAL`，约 47 段、2198 节点）；但执行层仍有问题，5 次进传送门验收全部失败。原版 `PathExecutor`、`MovementDiagonal/Parkour` 和全部 Baritone 命令尚未移植完。
- 旧的自己写的 `BaritoneNavigator` 不再作为目标，后续删除。

### v0.9.1-y-offset

- 客户端物理层增加“脚在实心方块内就抬到方块顶”的 unstick（最多抬 3 格）；出生点实测：玩家 `y=321`、`world_block_at(321)=Air`、`world_block_at(320)=Obsidian`。
- 修复后 Baritone 适配器的 `planStart` 与玩家坐标对齐（`y=321`），A* 能规划到传送门的 85 段路径（6670 节点）。
- 执行层仍有问题：临时执行器只走约 2 个节点、随后超时/被服务器拉回；5 次进传送门验收尚未重新跑，原版 `PathExecutor` 与全部命令仍未移植完。

### v0.9.2-y-map

- 把世界方块的 Y 映射改回标准 `minY=-64`，去掉抬玩家；现在 `GetBlock(x, y, z)` 读到的就是服务器 y 处的方块。
- 实测：玩家 `y=320`、`world_block_at(320)=Air`、`world_block_at(319)=Obsidian`；`planStart` 与玩家同为 `y=320`，路径节点也在 `y=320`。
- 执行器现在能完整走完 Baritone 路径：从 `(-101.5,320,74.5)` 走到传送门旁 `(-157.48,312,101.3)`，`stepsDone=84/85`，60 秒超时；之前只走 2 步。
- 还差“跳进传送门”的最后一步；这次尝试最终死亡，未进下界。5 次进传送门验收尚未重新跑。

## 组件

```
DSH 插件 (plugin/) ── HTTP ── 云端 hub (cloud/) ── WebSocket ── PC runner (runner/)
                                                             └── MCC 无头客户端 (Minecraft-Console-Client + patch)
                                                                   └── 2b2t.xin
```

| 目录 | 作用 |
| --- | --- |
| `plugin/` | DSH host 插件，注册 13 个 `ai2b2t_*` 工具和一段系统提示 |
| `runner/` | PC 常驻进程：启动/调度 MCC、MCP 调用、账号队列调度、安全策略、宏、存储整理 |
| `cloud/` | Node 22 云端 hub：plan/memory/accounts/jobs、状态持久化、runner 中继（REST + WebSocket） |
| `dashboard/` | 本地只读网页（默认 `127.0.0.1:8899`）：实时状态 + 可视化地图 |
| `patches/minecraft-console-client/` | 对上游 MCC 的补丁 + 新增 bot（`Ai2b2t.cs`）；MCC 本体不在此仓库 |
| `baritone-port/` | 独立的 Baritone C# 移植（原版逻辑；与 MCC 寻路分开） |
| `vendor/baritone-1.21.11.tar.gz` | Baritone 1.21.11 原始源码归档（LGPL-3.0） |
| `scripts/` | runner 启停、Xaero 地标导入 |
| `contract/protocol.md` | 插件 ↔ hub ↔ runner 的线协议与数据模型 |
| `config/`、`examples/` | 配置样例（不含真实密钥） |

## 功能

- **进服**：离线账号 `/l`、`/reg`、指南针加入、排队、答题（题库内置）、自动重进。
- **账号调度**：每个 IP 限制 1 个登录/排队 + 2 个主服；多账号队列调度。
- **MCP 工具桥**：读聊天/实体/背包/容器、移动、挖放、攻击、打开箱子、看方块等。
- **安全策略**（runner 强制）：
  - 基地范围内默认不挖不建；必须显式 `allowBase:true`；地表/基地外放置需 `allowOutsideBase:true`。
  - 采矿默认要求离基地 ≥ 10,000 格。
  - 公屏默认禁言；`/tell` 中的基地/珍珠坐标、密码、token 等敏感信息拒绝发送。
  - 敌对生物自动打；中立不打；玩家打 3 次以上才进入 10 分钟仇恨（主动 PvP 需显式允许）。
- **副手自动图腾**：后台检测，用 `mcc_swap_offhand`（等价 F）把图腾换到副手，不占主手。
- **NoHunger**：MCC 层默认开启（`MCC_NO_HUNGER=1`，做法参考 Meteor AntiHunger）。
- **长途移动**：`ai2b2t_travel` 阻塞等待；`goto/travel` 自动拆成约 24 格短腿；未加载区块拒绝寻路；A* 下降节点必须进入空地且落点安全，不再穿过实心屋顶。
- **靠近方块**：`goto/travel` 精确目标无路时自动按半径搜索可达站位（默认 2 格，`radius` 最大 6，`near:false` 关闭），用于“走到箱子/拉杆旁边”。
- **珍珠点**：`/tell <bot> <点名字>` 精确触发；100 格内走过去右键拉杆；校验目标必须是拉杆/活板门/按钮/门。
- **基地/地标**：
  - `memory.waypoints` 可写地标库；`ai2b2t_waypoints` 支持 list/get/add/update/delete。
  - Xaero 地标导入脚本（默认排除死亡点）；导入时可生成 `base.markers/exits/regions`。
  - `AI` 也可以用 `mcc_block_scan`/`mcc_blocks_find`/`mcc_entities_list` 读已加载世界。
- **存储整理**：`storage_scan` / `storage_put` / `storage_take` / `storage_rebalance`，按 `memory.storage` 的“区域→类别→箱子”规则移动物品。
- **输出精简**：`status` 合并账号、只显示活动 job；`observe` 默认不返回背包/玩家/事件，私信默认最近 3 条；需要时显式传 `includeInventory`/`includePlayers`/`includeEvents`。
- **本地仪表盘**：只读网页实时看机器人状态、背包、聊天、计划；地图以机器人居中（默认约 4 px/格），每个在线机器人一个视图，多个时左右分屏；缩放不设上下限（任意正数输入 + 滚轮 + ±），拖动平移，跟随/定位会回到机器人（离线保留上次位置），显示光标/机器人坐标和维度，并绘制轨迹/地标/基地范围/箱子/附近玩家。

## 快速开始

### 0. 前置

- Windows PC（runner），Node.js ≥ 22
- .NET 10 SDK（编译 MCC）
- Git
- DeepSeek Harness（DSH）
- 一个 2b2t.xin 账号（离线服，需 `/reg` 或 `/l`）
- 一台可运行云端 hub 的 Linux 服务器（也可以本机先跑）

### 1. 编译带补丁的 MCC

本仓库不复制上游 MCC 源码；请把上游克隆到本仓库根目录下的 `Minecraft-Console-Client/`（补丁里的 csproj 会引用同级的 `baritone-port/`），并应用补丁：

```bash
git clone https://github.com/MCCTeam/Minecraft-Console-Client.git Minecraft-Console-Client
cd Minecraft-Console-Client
git checkout f2d75155e3df703b61ca5bf6c72b9ebd79c5ae74
git submodule update --init --recursive
git apply --binary /path/to/ai-2b2t/patches/minecraft-console-client/mcc-ai2b2t.patch
```

补丁会新增 `MinecraftClient/ChatBots/Ai2b2t.cs`、`G_ues的机器人.cs`，并修改协议/物理/寻路/MCP/翻译等文件；`MinecraftClient.csproj` 还会链接 `../baritone-port/Baritone`。然后发布：

```bash
export DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1
dotnet publish MinecraftClient/MinecraftClient.csproj -c Release -r win-x64 \
  --self-contained true \
  -p:PublishSingleFile=false -p:IncludeNativeLibrariesForSelfExtract=true \
  -o out-win-x64
```

把产物放到 runner 配置里的 `mccExe`（默认 `build/mcc-win-x64/MinecraftClient.exe`）。

> 补丁基于上游 commit `f2d75155e3df703b61ca5bf6c72b9ebd79c5ae74`；上游许可证是 **CDDL 1.0**，补丁部分也按 CDDL 1.0 提供，见 `patches/minecraft-console-client/LICENSE.md`。

### 2. 启动云端 hub

```bash
cd cloud
npm install
# 必填：AI2B2T_AGENT_TOKEN / AI2B2T_RUNNER_TOKEN / AI2B2T_STATE_KEY
cp ../examples/hub.example.json ./seed.json   # 改成自己的 token/账号
export AI2B2T_SEED_FILE=./seed.json
node hub.mjs --check
node hub.mjs
```

生产部署建议放在 HTTPS/WSS 反向代理后，例如把 `/ai2b2t/*` 转到 `127.0.0.1:8791`；部署、环境变量和校验见 [`cloud/README.md`](cloud/README.md)。

### 3. 配置并启动 runner

```bash
cp config/runner.example.json config/runner.json
mkdir -p .secrets
cp examples/hub.example.json .secrets/hub.json
```

填写：

- `config/runner.json`：`hubUrl`（或 `wsUrl`）、`runnerToken`、`name`、`mccExe`、`secretsFile`。
- `.secrets/hub.json`：hub 的 `agentToken`/`runnerToken`/`stateKey`、账号（`name`/`password`/`role`）。

然后：

```powershell
# 在 ai-2b2t 根目录
pwsh -File scripts\start-runner.ps1
# 或
cd runner; npm start
```

`.secrets/`、`config/runner.json`、`config/waypoints.json`、`logs/` 都已 gitignore；不要提交。

### 4. 安装 DSH 插件

把 `plugin/` 安装为本地 DSH 插件（或打包为 bundle），启用后在 **插件 → ai2b2t** 配置：

- `hubUrl`：你的 hub 地址（默认 `http://127.0.0.1:8791`）
- `agentToken`：hub 的 `agentToken`（开源版不内置任何 token）
- `deviceName`：可选，写入 plan/memory 的 `updatedBy`

插件安装后会出现 13 个工具：`ai2b2t_status/start/stop/observe/action/batch/macro/travel/plan/memory/waypoints/accounts/job`。详见 [`plugin/README.md`](plugin/README.md)。

### 5. 本地仪表盘（可选）

```powershell
# 在 ai-2b2t 根目录
pwsh -File scripts\start-dashboard.ps1
# 打开 http://127.0.0.1:8899
```

仪表盘读取 `.secrets/hub.json`，只监听本机回环地址；不向页面发送 token。它只读，不会启停机器人。详细说明见 [`dashboard/README.md`](dashboard/README.md)。

### 6. 账号与地标

- 账号建议通过 DSH 工具 `ai2b2t_accounts` 管理（密码只写不读），或编辑本地 `.secrets/hub.json`。
- 可选：把你的 Xaero 小地图命名地标导入云端：

```bash
XAERO_DIR="/path/to/.minecraft/versions/2B2T/xaero/minimap/Multiplayer_2b2t.xin" \
node scripts/import-waypoints.mjs --dry-run
XAERO_DIR="..." node scripts/import-waypoints.mjs
```

只导入命名地标，默认不导入死亡点；重复名字会自动加“维度 + 坐标”后缀。

## 安全与隐私

- 真实密码、token、账号名、基地/地标坐标、私聊日志、Xaero 地标文件都 **不要** 提交到公开仓库。仓库的 `.gitignore` 已忽略 `.secrets/`、`config/runner.json`、`config/waypoints.json`、`logs/`、`build/` 等。
- 插件/runner 默认禁止公屏、禁止发送敏感坐标、基地内默认禁止挖放。
- 只有用户明确要求时才启动/操作机器人；runner 不会在启动时自动拉起账号。
- 生产环境请使用自己生成的强 token，不要把本仓库的示例配置直接用于公网。

## 当前状态与限制

这是可用的最小版本，不是全功能版：

- **MCC 协议默认 1.21.10（protocol 773）**。服务器主力版本是 1.21.10；1.20.4 是旧客户端经 ViaVersion 转过去的，会有 1 格 Y 偏移。
- **关键修复（2026-12-23 18:xx）**：本服务器主世界实际是 24 个 section（-64..319 的 384 高世界），但登录/排队阶段的 dimension 包仍报旧版 `minY=0, height=256`；1.21.10 原生客户端因此只读 16 个 section（`consumed` 约为 `dataSize` 的一半），顶部 8 个 section（含 320 平台）全部丢失，方块整体偏 1 格。修复：进入主服后强制标准 384 高、`minY=-63`（对应服务器的 1 格偏移），并让 `ChunkBlockY` 按 `minY` 相对取模；同时处理登录 16 section 列到主服 24 section 列的扩容。修复后所有 chunk 满足 `consumed == dataSize`，平台方块出现在 `y=319/320`，玩家在 `y=320`、health 20。
- 已加：A* 下降节点必须进入空地且落点安全、未加载区块物理保护、半格起点修正、跳跃目标面高度、长距离 24 格短腿、45-60s 到点等待、靠近方块自动寻找可达站位、玩家在平台边缘/洞口时按上方整数节点起步。
- 仍未完成：`1.21.10` 的 compass 加入偶尔被服务器踢 `Invalid packet`，需要重试；出生点有玩家蹲杀；自动路线（进地狱、下道、基地）**还没有端到端跑通**。机器人最近一次停在平台洞口边缘，尚未继续走。
- **23:50 最新进展**：补上了 1.21.10 的 `ActionBar`、`SetTitleText`、`SetTitleSubTitle`、`SetTitleTime` 解析（之前只处理旧 Title 包，排队小字读不到）；排队状态会锁存，登录成功不会覆盖；主服识别改用“远离登录出生点 + 384 高度”，不再依赖玩家 Y>255（主服在 256 以下也能识别）；进入主服成功（出生点约 `135,316,169`，health 20）。出生点仍有 1 格 Y 偏移/脚陷在方块里的情况，已加 A* 起点抬升和下一格台阶支持，能短距离移动但暂时走不出出生点；compass 加入/排队仍偶发无响应。尚未进地狱。

### MCC 协议版本实测（2026-12-23）

| 版本 | 结果 |
| --- | --- |
| 1.20.1 | 能进主服；传送门屋顶客户端只看到 `y=318/317` 的方块，玩家在 `y=320`；向屋顶外精确寻路 `pathFound=false` |
| 1.20.4 | 能进主服；ViaVersion 下平台在 `y=317/316`，玩家 `y=319/320`，比 1.21.10 少 1 格；旧默认 |
| 1.20.6 | 能进主服；区块读空（半径 3 扫描 0 个方块） |
| 1.21.4 / 1.21.5 | 能进主服（已给 block entity 解析加容错，不再崩）；区块仍然读空 |
| 1.21.10 | **能进主服；加高度/偏移修复后平台在 `y=319/320`，玩家 `y=320`，chunk 字节对齐。当前默认** |
| 1.21.11 | block entity 不再崩，但 compass 加入重试 15 次耗尽并断开，未进主服 |
| 26.1 / 1.21.11（旧构建） | `ChunkData` NBT 解码崩溃 |

结论：**1.21.10 + 高度/偏移补偿**是当前正确路径；1.20.4 经 ViaVersion 会稳定少 1 格，1.21.4/1.21.5 区块读空，1.21.11 加入不稳定。

### 2026-12-23 17:40–18:30 追加实测

- `1.20.4` 的 chunk 消费字节校验全部满足 `consumed == dataSize`；但 `minY=-64` 与服务器的 `-63` 差 1，平台只到 `y=317/316`。
- `1.21.10` 进入主服前 dimension 报 `0/256`，只读 16 section，`consumed` 约为 `dataSize` 一半；强制 `minY=-63, height=384` 后 `consumed == dataSize`，`(-123,319,49)` 等平台方块可见，`y=320` 还有黑曜石/下界合金块；玩家在 `y=320`。
- 平台是高速公路组织在 `-1000..1000` 范围玩家自建的，非服务器结构；有大量物理/漏洞，不能假设全是同一方块。机器人在平台洞口的 A* 起点/边缘需要向上取整；该修复已编译，尚未在真实平台上完成移动验证。
- 机器人曾从 `y=320` 掉到 `y=299`、`health=0`，已停机；当前主号已停，`s2` blocked。
- 鞘翅飞行未实现。
- 存储整理宏已实现，尚未在真实仓库完成装/取/整理的完整实测。
- 敌对生物/玩家仇恨、无饥饿、自动图腾已有代码/部分实测，真实战斗仍需验证。
- 排队答题、机器验证处理有代码，但未在真实排队场景完整验证。
- 自动扩建/光照等级/通道自动识别未做；当前由 AI 通过扫描 + `memory.base` 维护。

## 许可证

- 本仓库自有代码（`runner/`、`plugin/`、`cloud/`、`dashboard/`、`scripts/`、文档）：**MIT**，见 [`LICENSE`](LICENSE)。
- `patches/minecraft-console-client/` 下的 MCC 补丁及新增文件：**CDDL 1.0**，见 [`patches/minecraft-console-client/LICENSE.md`](patches/minecraft-console-client/LICENSE.md)。
- 上游 [Minecraft-Console-Client](https://github.com/MCCTeam/Minecraft-Console-Client) 为 CDDL 1.0；第三方依赖见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。

## 致谢

- [Minecraft-Console-Client](https://github.com/MCCTeam/Minecraft-Console-Client) 提供无头客户端、协议与 MCP 基础。
- DeepSeek Harness 提供插件/工具运行环境。
- 感谢 2b2t.xin 社区的各种工具与公开资料。

## 免责声明

本项目仅供学习、研究和自建环境使用。自动化客户端、自动答题、NoHunger 等功能可能违反目标服务器的规则，使用前请自行确认；账号封禁、数据丢失、服务器处罚等风险由使用者自行承担。请勿将本项目用于未经授权的服务器，也不要提交任何真实的密码、token、账号或基地坐标。
