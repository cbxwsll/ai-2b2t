# ai-2b2t 本地仪表盘

只读的本地网页：实时看机器人状态 + 可视化地图。默认只监听 `127.0.0.1:8899`，不暴露公网；页面不会收到 hub token。

## 启动

```powershell
# 在项目根目录
pwsh -File scripts\start-dashboard.ps1
# 然后打开 http://127.0.0.1:8899
```

或：

```bash
node dashboard/server.mjs
```

服务端从 `.secrets/hub.json` 读取 `hub.publicUrl` 和 `hub.agentToken`（也可以用环境变量 `AI2B2T_HUB_URL` / `AI2B2T_AGENT_TOKEN` 覆盖）。如果提示缺少 token，请先配置和 runner 相同的 `.secrets/hub.json`。

## 显示内容

- **机器人状态**：当前账号/阶段/服务器/位置/血量/饱食/MCP/警告/伤害/仇恨；活动 job
- **任务计划**：目标、当前步骤、下一步、步骤列表
- **背包**：物品汇总、快捷栏、副手
- **附近玩家 / 实体**：距离、实体类型统计
- **聊天 / 私信**：最近聊天和私信
- **地标**：`memory.waypoints`，点击可在地图上定位
- **地图**（每个在线机器人一个视图；多个机器人时左右分屏）：
  - 默认以机器人居中、约 4 px/格，不自动缩到“适配全部地标”
  - 每个视图独立：账号/位置、维度、跟随/定位、缩放滑块/按钮、光标坐标
  - 缩放范围约 0.005–256 px/格（对数滑块 + 滚轮 + ± 按钮），不再限制在 0.5–32
  - 跟随/定位：点击“跟随”或“定位”都会回到机器人；拖动/缩放/切维度会退出跟随
  - 机器人离线时保留上次位置（浏览器 localStorage）：可继续跟随/定位，显示为琥珀色“上次位置”；没有上次位置时按钮禁用
  - 机器人实时位置、移动轨迹
  - Xaero 导入地标
  - 基地保护范围（`memory.base.regions`）
  - 存储箱（`memory.storage.chests`）
  - 附近玩家
  - 滚轮缩放、拖动平移、定位机器人；“跟随”开关回到机器人
  - 主世界/下界/末地切换

## 数据来源

- `GET /api/state`（hub，agent token）：plan / memory / accounts / runner / jobs
- `POST /api/rpc` `{method:"observe", ...}`（hub → runner）：所有在线账号的位置、血量、背包、玩家、聊天等；每个账号一个地图视图
- 服务端用 SSE `/api/stream` 约每 2.5 秒推送一次；页面只读，无写操作

## 配置

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `AI2B2T_DASHBOARD_PORT` | `8899` | 本地端口 |
| `AI2B2T_DASHBOARD_HOST` | `127.0.0.1` | 监听地址；不要改成公网 |
| `AI2B2T_DASHBOARD_POLL_MS` | `2500` | 刷新间隔（最小 1000） |
| `AI2B2T_HUB_URL` | `.secrets/hub.json` 的 `hub.publicUrl` | hub 地址 |
| `AI2B2T_AGENT_TOKEN` | `.secrets/hub.json` 的 `hub.agentToken` | agent token |
| `AI2B2T_SECRETS_FILE` | `.secrets/hub.json` | 配置文件路径 |

## 说明

- 机器人没在线时，地图仍会显示地标/基地/箱子；位置/背包等要等机器人运行才有。
- 仪表盘是只读的，不会启动/停止机器人，也不会向公屏或私聊发消息。
- 不要把该端口暴露到公网；如果必须远程访问，请放在带认证的反向代理后。
- 当前为最小可用版：没有历史回放、没有 Xaero 地图贴图叠加；轨迹是浏览器端按最近位置累积的，刷新页面会清空。
- 坐标显示：视图标题显示机器人位置（离线显示“上次”），右下角显示鼠标所在世界坐标；缩放值显示为“px/格”。
