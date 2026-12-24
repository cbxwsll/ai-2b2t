using System;

namespace Baritone.Pathing
{
    /// <summary>
    /// Port of the subset of baritone.pathing.movement.MovementHelper used by
    /// path cost calculation. Block identity is represented by BlockState.Name
    /// and the boolean flags filled by the adapter; block classes that Baritone
    /// checks by instanceof are represented by those flags.
    /// </summary>
    public static class MovementHelper
    {
        public static bool CanWalkOn(CalculationContext context, int x, int y, int z)
        {
            return CanWalkOn(context, x, y, z, context.Get(x, y, z));
        }

        public static bool CanWalkOn(CalculationContext context, int x, int y, int z, BlockState state)
        {
            if (state.IsAir || state.IsLiquid)
                return false;
            if (state.Name == "NetherPortal")
                return false;
            // Port of baritone.pathing.movement.MovementHelper.canWalkOnBlockState.
            if (state.IsBlockNormalCube && state.Name is not ("MagmaBlock" or "BubbleColumn" or "HoneyBlock"))
                return true;
            // Solid spawn-platform blocks that the shape table may not mark as
            // full cubes in this adapter.
            if (state.Name is "Obsidian" or "CryingObsidian" or "NetheriteBlock" or "RespawnAnchor" or "Bedrock")
                return true;
            if (state.Name is "Azalea")
                return true;
            if (state.IsLadder || (state.IsVine && BaritoneSettings.AllowVines))
                return true;
            if (state.Name is "Farmland" or "DirtPath" or "SoulSand")
                return true;
            if (state.Name is "EnderChest" or "Chest" or "TrappedChest")
                return true;
            if (state.Name.Contains("Glass", StringComparison.Ordinal))
                return true;
            if (state.IsStairs)
                return true;
            if (state.IsSlab)
                return !state.IsBottomSlab || BaritoneSettings.AllowWalkOnBottomSlab;
            return false;
        }

        public static bool MustBeSolidToWalkOn(CalculationContext context, int x, int y, int z, BlockState state)
        {
            return state.IsSolid;
        }

        public static bool CanWalkThrough(CalculationContext context, int x, int y, int z)
        {
            return CanWalkThrough(context, x, y, z, context.Get(x, y, z));
        }

        public static bool CanWalkThrough(CalculationContext context, int x, int y, int z, BlockState state)
        {
            if (state.IsAir)
                return true;
            if (state.IsPortal)
                return true;
            if (state.Name == "Cobweb" || state.IsCobweb)
                return false;
            if (state.Name == "NetherPortal")
                return true;
            if (state.IsSolid)
                return false;
            if (state.IsLiquid)
                return false;
            if (state.Name == "Carpet" || state.IsCarpet)
                return false;
            if (state.Name == "Snow" || state.IsSnow)
                return false;
            return state.IsPathfindable;
        }

        public static bool FullyPassable(CalculationContext context, int x, int y, int z)
        {
            return FullyPassable(context, x, y, z, context.Get(x, y, z));
        }

        public static bool FullyPassable(CalculationContext context, int x, int y, int z, BlockState state)
        {
            if (state.IsAir)
                return true;
            if (state.IsSolid || state.IsLiquid || state.IsClimbable || state.IsPortal)
                return false;
            if (state.Name == "Cobweb" || state.Name == "Vine" || state.Name == "Ladder")
                return false;
            return state.IsPathfindable;
        }

        public static bool IsWater(BlockState state) => state.IsWater;
        public static bool IsLava(BlockState state) => state.IsLava;
        public static bool IsLiquid(BlockState state) => state.IsLiquid;
        public static bool IsSoulSand(BlockState state) => state.IsSoulSand || state.Name == "SoulSand";
        public static bool IsLadder(BlockState state) => state.IsLadder || state.Name is "Ladder" or "Vine";
        public static bool IsVine(BlockState state) => state.IsVine || state.Name == "Vine";
        public static bool IsFalling(BlockState state) => state.IsFalling;
        public static bool IsBlockNormalCube(BlockState state) => state.IsBlockNormalCube;
        public static bool IsCarpet(BlockState state) => state.IsCarpet || state.Name == "Carpet";
        public static bool IsSnow(BlockState state) => state.IsSnow || state.Name == "Snow";
        public static bool IsSlab(BlockState state) => state.IsSlab;
        public static bool IsReplaceable(int x, int y, int z, BlockState state, BlockStateInterface bsi) => state.IsReplaceable;
        public static bool IsBottomSlab(BlockState state) => state.IsBottomSlab;

        public static bool IsFlowing(int x, int y, int z, BlockState state, BlockStateInterface bsi)
        {
            // The adapter marks flowing liquids as non-source; baritone uses
            // this to avoid walking into moving water/lava.
            return state.IsLiquid && !state.IsReplaceable && state.Hardness < 0;
        }

        public static bool IsDoor(BlockState state) => state.IsDoor;
        public static bool IsOpenable(BlockState state) => state.IsDoor || state.IsFenceGate;
        public static bool AvoidWalkingInto(BlockState state) => state.CanHarmPlayers;

        public static bool CanUseFrostWalker(CalculationContext context, BlockState state) => false;

        public static bool CanPlaceAgainst(BlockStateInterface bsi, int x, int y, int z)
        {
            BlockState state = bsi.Get0(x, y, z);
            return state.IsSolid || state.IsClimbable;
        }

        public static bool CanPlaceAgainst(BlockStateInterface bsi, int x, int y, int z, BlockState state)
        {
            return state.IsSolid || state.IsClimbable;
        }

        /// <summary>
        /// Port of getMiningDurationTicks. With allowBreak=false any block that
        /// cannot be walked through is impassable. With allowBreak=true the
        /// block hardness is used; tool/enchantment speed is added by the
        /// adapter later.
        /// </summary>
        public static double GetMiningDurationTicks(CalculationContext context, int x, int y, int z,
            BlockState state, bool includeFalling)
        {
            if (!context.AllowBreak)
                return CanWalkThrough(context, x, y, z, state) ? 0 : ActionCosts.COST_INF;
            if (CanWalkThrough(context, x, y, z, state))
                return 0;
            double hardness = Math.Max(0, state.Hardness);
            return (hardness * 20.0) / 1.0 + context.BreakBlockAdditionalCost;
        }

        public static double GetMiningDurationTicks(CalculationContext context, int x, int y, int z, bool includeFalling)
        {
            return GetMiningDurationTicks(context, x, y, z, context.Get(x, y, z), includeFalling);
        }

        public static bool AvoidBreaking(CalculationContext context, int x, int y, int z, BlockState state)
        {
            if (state.Name == "Ice" || state.Name == "Bedrock" || state.Name == "Barrier")
                return true;
            if (state.IsPortal)
                return true;
            return false;
        }
    }
}
