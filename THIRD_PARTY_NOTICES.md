# Third-party notices

## Minecraft Console Client (MCC)

- Project: https://github.com/MCCTeam/Minecraft-Console-Client
- Base commit used by `patches/minecraft-console-client/mcc-ai2b2t.patch`:
  `f2d75155e3df703b61ca5bf6c72b9ebd79c5ae74`
- License: Common Development and Distribution License (CDDL) Version 1.0
- The upstream license text is included at
  `patches/minecraft-console-client/LICENSE.md`.
- Files added or modified by the patch are provided under CDDL 1.0.

## Baritone

- Project: https://github.com/MeteorDevelopment/baritone
- Branch/commit archived as `vendor/baritone-1.21.11.tar.gz`: `1.21.11` / `048a403de15e127ad719cb3fb2ac8e2e317ff2c3`
- License: GNU Lesser General Public License v3.0 (LGPL-3.0) with the
  Baritone anime exception; see `vendor/baritone/LICENSE`.
- The C# port under `baritone-port/` is derived from the Baritone source and
  is provided under the same LGPL-3.0 terms. Original file/class structure and
  attribution are retained where applicable.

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
