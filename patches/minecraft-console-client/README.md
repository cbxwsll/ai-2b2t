# Minecraft Console Client patch

This directory contains the changes required on top of upstream
[Minecraft-Console-Client](https://github.com/MCCTeam/Minecraft-Console-Client).

- Base commit: `f2d75155e3df703b61ca5bf6c72b9ebd79c5ae74`
- License: CDDL 1.0 (see `LICENSE.md`, copied from upstream)
- Patch: `mcc-ai2b2t.patch`

## Apply

```bash
git clone https://github.com/MCCTeam/Minecraft-Console-Client.git
cd Minecraft-Console-Client
git checkout f2d75155e3df703b61ca5bf6c72b9ebd79c5ae74
git submodule update --init --recursive
git apply --binary /path/to/ai-2b2t/patches/minecraft-console-client/mcc-ai2b2t.patch
```

The patch adds:

- `MinecraftClient/ChatBots/Ai2b2t.cs` — 2b2t.xin login/register/quiz/queue/compass
  assistant, state JSON, chat/container helpers, damage/threat tracking, NoHunger
  and offhand/totem support.
- `MinecraftClient/ChatBots/G_ues的机器人.cs` — reference bot (disabled by default).
- `Mcp/MccMcpCapabilities.cs`, `Mcp/MccMcpToolSet.cs`, `Mcp/IMccMcpCapabilities.cs`
  — MCP tools used by the runner (movement, blocks, containers, inventory,
  player state, offhand swap, etc.).
- `Mapping/Movement.cs` — A* start/goal adjustment for partial-block feet
  (half slabs/carpets) and chunk-loading-safe movement.
- `McClient.cs` — jump target surface height, chunk guard in `MoveTo`,
  `SwapHands`, damage event dispatch, and related hooks.
- `Protocol/Handlers/Protocol18.cs`, `Protocol/IMinecraftComHandler.cs`,
  `Scripting/ChatBot.cs`, `Settings.cs`, resources/translations — NoHunger,
  damage events, config and UI strings.

## Build

```bash
export DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1
dotnet publish MinecraftClient/MinecraftClient.csproj -c Release -r win-x64 \
  --self-contained true \
  -p:PublishSingleFile=false -p:IncludeNativeLibrariesForSelfExtract=true \
  -o out-win-x64
```

The runner sets `MinecraftVersion = "1.20.4"` in `runner/src/mcc-config.js`.
1.20.4 is the version that matched the server's spawn blocks in testing;
1.20.1 showed ghost blocks at spawn, 1.20.6 decoded chunks as empty, and
1.21.11/26.1 crashed on chunk NBT in our tests.
