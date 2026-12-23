# Third-party notices

## Minecraft Console Client (MCC)

- Project: https://github.com/MCCTeam/Minecraft-Console-Client
- Base commit used by `patches/minecraft-console-client/mcc-ai2b2t.patch`:
  `f2d75155e3df703b61ca5bf6c72b9ebd79c5ae74`
- License: Common Development and Distribution License (CDDL) Version 1.0
- The upstream license text is included at
  `patches/minecraft-console-client/LICENSE.md`.
- Files added or modified by the patch are provided under CDDL 1.0.

## Node dependencies

The Node packages are installed by `npm` and are not vendored in this repository:

- `ws` (MIT) - WebSocket client/server used by the hub, runner and plugin tests.
- DSH plugin packages (`@deepseek-ai/*`) are provided by the DeepSeek Harness
  installation; they are not vendored here.

## Other

- Xaero's Minimap / World Map is a separate project; the waypoint import script
  only reads its exported server waypoint text files. No Xaero code is included.
- Minecraft is a trademark of Mojang/Microsoft. This project is not affiliated
  with Mojang, Microsoft, or 2b2t.xin.
