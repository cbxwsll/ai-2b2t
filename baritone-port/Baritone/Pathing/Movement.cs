using System;
using System.Collections.Generic;

namespace Baritone.Pathing
{
    /// <summary>
    /// Port of baritone.pathing.movement.Movement. This round ports the
    /// cost/valid-position half used by A* and Path; execution is added with
    /// PathExecutor.
    /// </summary>
    public abstract class Movement : IMovement
    {
        public static readonly BaritoneDirection[] HORIZONTALS_BUT_ALSO_DOWN_____SO_EVERY_DIRECTION_EXCEPT_UP =
        {
            BaritoneDirection.North, BaritoneDirection.South, BaritoneDirection.East,
            BaritoneDirection.West, BaritoneDirection.Down
        };

        protected readonly BetterBlockPos src;
        protected readonly BetterBlockPos dest;
        protected readonly BetterBlockPos[] positionsToBreak;
        protected readonly BetterBlockPos? positionToPlace;
        private double? cost;
        private bool? calculatedWhileLoaded;
        private HashSet<BetterBlockPos>? validPositionsCached;

        protected Movement(BetterBlockPos src, BetterBlockPos dest, BetterBlockPos[] positionsToBreak,
            BetterBlockPos? positionToPlace = null)
        {
            this.src = src;
            this.dest = dest;
            this.positionsToBreak = positionsToBreak;
            this.positionToPlace = positionToPlace;
        }

        public double GetCost()
        {
            if (cost is null)
                throw new InvalidOperationException("Cost has not been calculated");
            return cost.Value;
        }

        public double GetCost(CalculationContext context)
        {
            cost ??= CalculateCost(context);
            return cost.Value;
        }

        public abstract double CalculateCost(CalculationContext context);

        public double RecalculateCost(CalculationContext context)
        {
            cost = null;
            return GetCost(context);
        }

        public void Override(double value) => cost = value;

        protected abstract HashSet<BetterBlockPos> CalculateValidPositions();

        public HashSet<BetterBlockPos> GetValidPositions()
        {
            validPositionsCached ??= CalculateValidPositions();
            return validPositionsCached;
        }

        public virtual MovementStatus Update() => throw new NotSupportedException("execution is ported with PathExecutor");

        public virtual bool SafeToCancel() => true;

        public BetterBlockPos GetSrc() => src;
        public BetterBlockPos GetDest() => dest;

        public void Reset()
        {
            // Execution-state reset is filled in with MovementState.
        }

        public void ResetBlockCache()
        {
        }

        public BlockPos GetDirection() => new(dest.X - src.X, dest.Y - src.Y, dest.Z - src.Z);

        public void CheckLoadedChunk(CalculationContext context)
        {
            calculatedWhileLoaded = context.Bsi.WorldContainsLoadedChunk(dest.X, dest.Z);
        }

        public bool CalculatedWhileLoaded()
        {
            return calculatedWhileLoaded ?? true;
        }
    }
}
