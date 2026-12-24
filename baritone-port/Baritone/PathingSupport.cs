using System;
using System.Collections.Generic;
using Baritone.Goals;

namespace Baritone.Pathing
{
    /// <summary>Port of baritone.api.pathing.calc.IPathFinder.</summary>
    public interface IPathFinder
    {
        Goal GetGoal();
        PathCalculationResult Calculate(long primaryTimeout, long failureTimeout);
        bool IsFinished();
        IPath? PathToMostRecentNodeConsidered();
        IPath? BestPathSoFar();
    }

    /// <summary>
    /// Port of baritone.utils.pathing.Favoring without mob avoidance (mob
    /// avoidance is a separate behavior that will be ported with the processes).
    /// </summary>
    public sealed class Favoring
    {
        private readonly Dictionary<long, double> favorings = new();
        public const double DefaultReturnValue = 1.0;

        public Favoring(IPath? previous, CalculationContext context)
        {
            double coeff = context.BacktrackCostFavoringCoefficient;
            if (coeff != 1D && previous is not null)
            {
                foreach (BetterBlockPos pos in previous.Positions())
                    favorings[BetterBlockPos.LongHash(pos)] = coeff;
            }
        }

        public bool IsEmpty() => favorings.Count == 0;

        public double Calculate(long hash) => favorings.TryGetValue(hash, out double v) ? v : DefaultReturnValue;
    }

    /// <summary>
    /// Port of baritone.utils.pathing.PathBase.
    /// </summary>
    public abstract class PathBase : IPath
    {
        public abstract List<IMovement> Movements();
        public abstract List<BetterBlockPos> Positions();
        public abstract Goal GetGoal();
        public abstract int GetNumNodesConsidered();

        public IPath CutoffAtLoadedChunks(object bsi0)
        {
            if (!BaritoneSettings.CutoffAtLoadBoundary)
                return this;
            if (bsi0 is not BlockStateInterface bsi)
                return this;
            for (int i = 0; i < Positions().Count; i++)
            {
                BetterBlockPos pos = Positions()[i];
                if (!bsi.WorldContainsLoadedChunk(pos.X, pos.Z))
                    return new CutoffPath(this, i);
            }
            return this;
        }

        public IPath StaticCutoff(Goal destination)
        {
            int min = BaritoneSettings.PathCutoffMinimumLength;
            int length = ((IPath)this).Length();
            if (length < min)
                return this;
            if (destination is null || destination.IsInGoal(((IPath)this).GetDest()))
                return this;
            double factor = BaritoneSettings.PathCutoffFactor;
            int newLength = (int)((length - min) * factor) + min - 1;
            return new CutoffPath(this, newLength);
        }
    }

    /// <summary>Port of baritone.pathing.path.CutoffPath.</summary>
    public sealed class CutoffPath : PathBase
    {
        private readonly List<BetterBlockPos> path;
        private readonly List<IMovement> movements;
        private readonly int numNodes;
        private readonly Goal goal;

        public CutoffPath(IPath prev, int firstPositionToInclude, int lastPositionToInclude)
        {
            path = prev.Positions().GetRange(firstPositionToInclude, lastPositionToInclude - firstPositionToInclude + 1);
            movements = prev.Movements().GetRange(firstPositionToInclude, lastPositionToInclude - firstPositionToInclude);
            numNodes = prev.GetNumNodesConsidered();
            goal = prev.GetGoal();
            ((IPath)this).SanityCheck();
        }

        public CutoffPath(IPath prev, int lastPositionToInclude) : this(prev, 0, lastPositionToInclude) { }

        public override Goal GetGoal() => goal;
        public override List<IMovement> Movements() => movements;
        public override List<BetterBlockPos> Positions() => path;
        public override int GetNumNodesConsidered() => numNodes;
    }
}
