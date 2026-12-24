using System;
using Baritone.Goals;

namespace Baritone.Pathing
{
    /// <summary>
    /// Port of baritone.pathing.calc.PathNode.
    /// Source: src/main/java/baritone/pathing/calc/PathNode.java
    /// </summary>
    public sealed class PathNode : IEquatable<PathNode>
    {
        public readonly int x;
        public readonly int y;
        public readonly int z;

        /// <summary>Cached, should always equal goal.heuristic(pos).</summary>
        public readonly double estimatedCostToGoal;

        /// <summary>Total cost of getting from start to here. Mutable.</summary>
        public double cost;

        /// <summary>Should always equal estimatedCostToGoal + cost. Mutable.</summary>
        public double combinedCost;

        /// <summary>In the graph search, what previous node contributed to the cost.</summary>
        public PathNode? previous;

        /// <summary>Position in the binary heap for decrease-key. -1 means not open.</summary>
        public int heapPosition;

        public PathNode(int x, int y, int z, Goal goal)
        {
            previous = null;
            cost = ActionCosts.COST_INF;
            estimatedCostToGoal = goal.Heuristic(x, y, z);
            if (double.IsNaN(estimatedCostToGoal))
                throw new InvalidOperationException(
                    $"{goal} calculated implausible heuristic NaN at {SettingsUtil.MaybeCensor(x)} {SettingsUtil.MaybeCensor(y)} {SettingsUtil.MaybeCensor(z)}");
            heapPosition = -1;
            this.x = x;
            this.y = y;
            this.z = z;
        }

        public bool IsOpen() => heapPosition != -1;

        public override int GetHashCode() => (int)BetterBlockPos.LongHash(x, y, z);

        public bool Equals(PathNode? other) => other is not null && x == other.x && y == other.y && z == other.z;

        public override bool Equals(object? obj) => obj is PathNode other && Equals(other);
    }
}
