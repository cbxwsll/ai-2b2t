# Baritone port (C#) - plan and status

This folder is a faithful C# port of the Baritone source used by the plugin.
It is intentionally independent from MCC's `Mapping/Movement.cs` and
`mcc_move_to`: the original Baritone algorithm and command logic are ported
class by class, using MCC only as the world/player/IO adapter.

## Source

- Repository: https://github.com/MeteorDevelopment/baritone
- Branch: `1.21.11`
- Commit: `048a403de15e127ad719cb3fb2ac8e2e317ff2c3`
- Vendored source: `vendor/baritone/` (unmodified LGPL-3.0 source for reference).
- License: LGPL-3.0 with the Baritone anime exception. Ported files retain
  attribution and must keep the same license/notice when distributed.

## Porting order

1. Base values and goals
   - `BlockPos`, `BetterBlockPos`, `Vec3`, `Direction`, `ActionCosts`,
     `BaritoneSettings`, `SettingsUtil`
   - all 12 `Goal*` classes under `baritone.api.pathing.goals`
2. A* data structures
   - `PathNode`
   - `IOpenSet`, `BinaryHeapOpenSet`
3. A* core
   - `IPath`, `Path`, `PathCalculationResult`
   - `IPathFinder`, `AbstractNodeCostSearch`
   - `AStarPathFinder`, `Favoring`, `BetterWorldBorder`, `MutableMoveResult`
4. Movement layer
   - `CalculationContext`, `Movement`, `MovementState`, `Moves`,
     `MovementHelper`, `PrecomputedData`, `ToolSet`
   - `MovementTraverse`, `MovementAscend`, `MovementDescend`, `MovementFall`,
     `MovementDiagonal`, `MovementDownward`, `MovementParkour`, `MovementPillar`
5. Path executor and player adapter
   - `PathExecutor`, `CutoffPath`, `SplicedPath`, input override handling
   - `IPlayerContext`, `IWorldData`, `BlockStateInterface` adapters
   - `Baritone`/`PathingBehavior` equivalent process loop
6. Command layer, all original Baritone commands
   - `Command`, `CommandManager`, `DefaultCommands`, `CommandAlias`
   - every command in `baritone.command.defaults` (list below)
   - processes/behaviors needed by those commands
7. Plugin integration
   - expose all commands through the plugin (`mcc_baritone_command`)
   - each main-server entry re-scans nearest `NetherPortal` before `#goto nether_portal`
   - remove the old self-written `BaritoneNavigator`/`mcc_baritone_goto`

## Current status

| Area | Status |
| --- | --- |
| Vendored Baritone source | done (`vendor/baritone`) |
| `BlockPos`/`BetterBlockPos`/settings/action costs | ported |
| All 12 `Goal*` classes | ported, tests pass |
| `PathNode`, `IOpenSet`, `BinaryHeapOpenSet` | ported, tests pass |
| `IMovement`, `MovementStatus`, `Input`, `IPath`, `PathCalculationResult`, `MutableMoveResult`, `BetterWorldBorder` | ported, builds |
| `BlockState`, `IWorldData`, `BlockStateInterface`, `CalculationContext`, `MovementHelper` (walk/mining/water/portal subset) | ported, tests pass |
| `Movement` base (cost/valid-position), `Moves` enum/dispatch, `MovementTraverse/Ascend/Descend/Fall/Downward/Pillar` costs | ported, tests pass; diagonal/parkour still stubs |
| `Favoring`, `PathBase`, `CutoffPath`, `IPathFinder`, `AbstractNodeCostSearch`, `AStarPathFinder`, `Path` | ported; synthetic flat-world A* passes |
| MCC adapter `MccBaritoneWorld` + `mcc_baritone_plan` | added; live plan currently blocked by spawn Y offset/physics |
| A* core (`Path`, `AbstractNodeCostSearch`, `AStarPathFinder`) | pending |
| Movement classes | pending |
| `PathExecutor` + player/world adapter | pending |
| Commands (all) | pending |
| Plugin integration / in-game test | pending |

Latest verification: `dotnet run -c Release` in this folder passes all current
goal/heap tests.

## Original Baritone commands (all must be ported)

`axis`, `blacklist`, `build`, `click`, `come`, `eta`, `elytra`, `explore`,
`explorefilter`, `farm`, `find`, `follow`, `forcecancel`, `gc`, `goal`,
`goto`, `help`, `invert`, `litematica`, `mine`, `path`, `pickup`, `proc`,
`reloadall`, `render`, `repack`, `saveall`, `schematica`, `sel`, `set`,
`surface`, `thisway`, `tunnel`, `version`, `waypoints` (plus aliases from
`DefaultCommands.java`, e.g. `cancel`, `stop`, `goto`, `mine`, etc.).

A ported command is only counted when its original command logic and required
process/behavior are present, not a stub.
