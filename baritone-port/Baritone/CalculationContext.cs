using System;
using Baritone.Pathing;

namespace Baritone
{
    /// <summary>
    /// Port of baritone.pathing.movement.CalculationContext.
    /// Source: src/main/java/baritone/pathing/movement/CalculationContext.java
    /// Player-inventory/enchantment-dependent fields are supplied by the
    /// adapter (currently no throwaway, no water bucket, no frost walker).
    /// </summary>
    public class CalculationContext
    {
        public readonly bool SafeForThreadedUse;
        public readonly IWorldData World;
        public readonly BlockStateInterface Bsi;
        public readonly bool HasWaterBucket;
        public readonly bool HasThrowaway;
        public readonly bool CanSprint;
        public readonly double PlaceBlockCost;
        public readonly bool AllowBreak;
        public readonly bool AllowParkour;
        public readonly bool AllowParkourPlace;
        public readonly bool AllowJumpAtBuildLimit;
        public readonly bool AllowParkourAscend;
        public readonly bool AssumeWalkOnWater;
        public bool AllowFallIntoLava;
        public readonly int FrostWalker;
        public readonly bool AllowDiagonalDescend;
        public readonly bool AllowDiagonalAscend;
        public readonly bool AllowDownward;
        public int MinFallHeight = 3;
        public int MaxFallHeightNoWater;
        public readonly int MaxFallHeightBucket;
        public readonly double WaterWalkSpeed;
        public readonly double BreakBlockAdditionalCost;
        public double BacktrackCostFavoringCoefficient;
        public double JumpPenalty;
        public readonly double WalkOnWaterOnePenalty;
        public readonly BetterWorldBorder WorldBorder;

        public CalculationContext(IWorldData world, bool allowBreak = false, bool allowPlace = true,
            bool allowSprint = true, bool safeForThreadedUse = false)
        {
            SafeForThreadedUse = safeForThreadedUse;
            World = world;
            Bsi = new BlockStateInterface(world, safeForThreadedUse);
            HasThrowaway = false; // adapter sets this when a generic throwaway exists
            HasWaterBucket = false;
            CanSprint = allowSprint;
            PlaceBlockCost = BaritoneSettings.BlockPlacementPenalty;
            AllowBreak = allowBreak;
            AllowParkour = BaritoneSettings.AllowParkour;
            AllowParkourPlace = BaritoneSettings.AllowParkourPlace;
            AllowJumpAtBuildLimit = false;
            AllowParkourAscend = BaritoneSettings.AllowParkourAscend;
            AssumeWalkOnWater = BaritoneSettings.AssumeWalkOnWater;
            AllowFallIntoLava = false;
            FrostWalker = 0;
            AllowDiagonalDescend = BaritoneSettings.AllowDiagonalDescend;
            AllowDiagonalAscend = BaritoneSettings.AllowDiagonalAscend;
            AllowDownward = BaritoneSettings.AllowDownward;
            MinFallHeight = 3;
            MaxFallHeightNoWater = BaritoneSettings.MaxFallHeightNoWater;
            MaxFallHeightBucket = BaritoneSettings.MaxFallHeightBucket;
            WaterWalkSpeed = ActionCosts.WALK_ONE_IN_WATER_COST;
            BreakBlockAdditionalCost = BaritoneSettings.BlockBreakAdditionalPenalty;
            BacktrackCostFavoringCoefficient = BaritoneSettings.BacktrackCostFavoringCoefficient;
            JumpPenalty = BaritoneSettings.JumpPenalty;
            WalkOnWaterOnePenalty = BaritoneSettings.WalkOnWaterOnePenalty;
            WorldBorder = world.WorldBorder;
        }

        public BlockState Get(int x, int y, int z) => Bsi.Get0(x, y, z);
        public BlockState Get(BlockPos pos) => Get(pos.GetX(), pos.GetY(), pos.GetZ());
        public bool IsLoaded(int x, int z) => Bsi.IsLoaded(x, z);
        public string GetBlockName(int x, int y, int z) => Get(x, y, z).Name;

        public double CostOfPlacingAt(int x, int y, int z, BlockState current)
        {
            if (!HasThrowaway)
                return ActionCosts.COST_INF;
            if (IsPossiblyProtected(x, y, z))
                return ActionCosts.COST_INF;
            if (!WorldBorder.CanPlaceAt(x, z))
                return ActionCosts.COST_INF;
            if (!BaritoneSettings.AllowPlaceInFluidsSource && current.IsLiquid && current.IsWater)
                return ActionCosts.COST_INF;
            if (!BaritoneSettings.AllowPlaceInFluidsFlow && current.IsLiquid)
                return ActionCosts.COST_INF;
            return PlaceBlockCost;
        }

        public double BreakCostMultiplierAt(int x, int y, int z, BlockState current)
        {
            if (!AllowBreak)
                return ActionCosts.COST_INF;
            if (IsPossiblyProtected(x, y, z))
                return ActionCosts.COST_INF;
            return 1;
        }

        public double PlaceBucketCost() => PlaceBlockCost;
        public bool IsPossiblyProtected(int x, int y, int z) => false;
    }
}
