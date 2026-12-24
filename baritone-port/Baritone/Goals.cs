using System;
using System.Collections.Generic;
using System.Linq;
using System.Text;

namespace Baritone.Goals
{
    /// <summary>
    /// Port of baritone.api.pathing.goals.Goal and IGoalRenderPos.
    /// Source: src/api/java/baritone/api/pathing/goals/*.java
    /// </summary>
    public interface Goal
    {
        bool IsInGoal(int x, int y, int z);
        double Heuristic(int x, int y, int z);
        bool IsInGoal(BlockPos pos) => IsInGoal(pos.GetX(), pos.GetY(), pos.GetZ());
        double Heuristic(BlockPos pos) => Heuristic(pos.GetX(), pos.GetY(), pos.GetZ());
        double Heuristic() => 0;
    }

    public interface IGoalRenderPos
    {
        BlockPos GetGoalPos();
    }

    public class GoalBlock : Goal, IGoalRenderPos
    {
        public readonly int x;
        public readonly int y;
        public readonly int z;

        public GoalBlock(BlockPos pos) : this(pos.GetX(), pos.GetY(), pos.GetZ()) { }

        public GoalBlock(int x, int y, int z)
        {
            this.x = x;
            this.y = y;
            this.z = z;
        }

        public bool IsInGoal(int x, int y, int z) => x == this.x && y == this.y && z == this.z;

        public double Heuristic(int x, int y, int z) => Calculate(x - this.x, y - this.y, z - this.z);

        public override bool Equals(object? o) => o is GoalBlock g && x == g.x && y == g.y && z == g.z;
        public override int GetHashCode() => (int)BetterBlockPos.LongHash(x, y, z) * 905165533;
        public override string ToString() => $"GoalBlock{{x={SettingsUtil.MaybeCensor(x)},y={SettingsUtil.MaybeCensor(y)},z={SettingsUtil.MaybeCensor(z)}}}";
        public BlockPos GetGoalPos() => new(x, y, z);

        public static double Calculate(double xDiff, int yDiff, double zDiff)
        {
            double heuristic = 0;
            heuristic += GoalYLevel.Calculate(0, yDiff);
            heuristic += GoalXZ.Calculate(xDiff, zDiff);
            return heuristic;
        }
    }

    public class GoalXZ : Goal
    {
        private static readonly double SQRT_2 = Math.Sqrt(2);
        private readonly int x;
        private readonly int z;

        public GoalXZ(int x, int z)
        {
            this.x = x;
            this.z = z;
        }

        public GoalXZ(BetterBlockPos pos) : this(pos.x, pos.z) { }

        public bool IsInGoal(int x, int y, int z) => x == this.x && z == this.z;
        public double Heuristic(int x, int y, int z) => Calculate(x - this.x, z - this.z);

        public override bool Equals(object? o) => o is GoalXZ g && x == g.x && z == g.z;

        public override int GetHashCode()
        {
            int hash = 1791873246;
            hash = hash * 222601791 + x;
            hash = hash * -1331679453 + z;
            return hash;
        }

        public override string ToString() => $"GoalXZ{{x={SettingsUtil.MaybeCensor(x)},z={SettingsUtil.MaybeCensor(z)}}}";

        public static double Calculate(double xDiff, double zDiff)
        {
            double x = Math.Abs(xDiff);
            double z = Math.Abs(zDiff);
            double straight;
            double diagonal;
            if (x < z)
            {
                straight = z - x;
                diagonal = x;
            }
            else
            {
                straight = x - z;
                diagonal = z;
            }
            diagonal *= SQRT_2;
            return (diagonal + straight) * BaritoneSettings.CostHeuristic;
        }

        public static GoalXZ FromDirection(Vec3 origin, float yaw, double distance)
        {
            float theta = (float)(yaw * Math.PI / 180.0);
            double x = origin.X - Math.Sin(theta) * distance;
            double z = origin.Z + Math.Cos(theta) * distance;
            return new GoalXZ((int)Math.Floor(x), (int)Math.Floor(z));
        }

        public int GetX() => x;
        public int GetZ() => z;
    }

    public class GoalYLevel : Goal
    {
        public readonly int level;

        public GoalYLevel(int level) => this.level = level;

        public bool IsInGoal(int x, int y, int z) => y == level;
        public double Heuristic(int x, int y, int z) => Calculate(level, y);

        public static double Calculate(int goalY, int currentY)
        {
            if (currentY > goalY)
                return ActionCosts.FALL_N_BLOCKS_COST[2] / 2 * (currentY - goalY);
            if (currentY < goalY)
                return (goalY - currentY) * ActionCosts.JUMP_ONE_BLOCK_COST;
            return 0;
        }

        public override bool Equals(object? o) => o is GoalYLevel g && level == g.level;
        public override int GetHashCode() => level * 1271009915;
        public override string ToString() => $"GoalYLevel{{y={SettingsUtil.MaybeCensor(level)}}}";
    }

    public class GoalNear : Goal, IGoalRenderPos
    {
        private readonly int x;
        private readonly int y;
        private readonly int z;
        private readonly int rangeSq;

        public GoalNear(BlockPos pos, int range)
        {
            x = pos.GetX();
            y = pos.GetY();
            z = pos.GetZ();
            rangeSq = range * range;
        }

        public bool IsInGoal(int x, int y, int z)
        {
            int xDiff = x - this.x;
            int yDiff = y - this.y;
            int zDiff = z - this.z;
            return xDiff * xDiff + yDiff * yDiff + zDiff * zDiff <= rangeSq;
        }

        public double Heuristic(int x, int y, int z)
        {
            int xDiff = x - this.x;
            int yDiff = y - this.y;
            int zDiff = z - this.z;
            return GoalBlock.Calculate(xDiff, yDiff, zDiff);
        }

        public double Heuristic()
        {
            int range = (int)Math.Ceiling(Math.Sqrt(rangeSq));
            var maybeAlwaysInside = new HashSet<double>();
            double minOutside = double.PositiveInfinity;
            for (int dx = -range; dx <= range; dx++)
            for (int dy = -range; dy <= range; dy++)
            for (int dz = -range; dz <= range; dz++)
            {
                double h = Heuristic(x + dx, y + dy, z + dz);
                if (h < minOutside && IsInGoal(x + dx, y + dy, z + dz))
                    maybeAlwaysInside.Add(h);
                else
                    minOutside = Math.Min(minOutside, h);
            }
            double maxInside = double.NegativeInfinity;
            foreach (double inside in maybeAlwaysInside)
                if (inside < minOutside)
                    maxInside = Math.Max(maxInside, inside);
            return maxInside;
        }

        public BlockPos GetGoalPos() => new(x, y, z);

        public override bool Equals(object? o) => o is GoalNear g && x == g.x && y == g.y && z == g.z && rangeSq == g.rangeSq;
        public override int GetHashCode() => (int)BetterBlockPos.LongHash(x, y, z) + rangeSq;
        public override string ToString() => $"GoalNear{{x={SettingsUtil.MaybeCensor(x)}, y={SettingsUtil.MaybeCensor(y)}, z={SettingsUtil.MaybeCensor(z)}, rangeSq={rangeSq}}}";
    }

    public class GoalTwoBlocks : Goal, IGoalRenderPos
    {
        protected readonly int x;
        protected readonly int y;
        protected readonly int z;

        public GoalTwoBlocks(BlockPos pos) : this(pos.GetX(), pos.GetY(), pos.GetZ()) { }

        public GoalTwoBlocks(int x, int y, int z)
        {
            this.x = x;
            this.y = y;
            this.z = z;
        }

        public bool IsInGoal(int x, int y, int z) => x == this.x && (y == this.y || y == this.y - 1) && z == this.z;

        public double Heuristic(int x, int y, int z)
        {
            int xDiff = x - this.x;
            int yDiff = y - this.y;
            int zDiff = z - this.z;
            return GoalBlock.Calculate(xDiff, yDiff < 0 ? yDiff + 1 : yDiff, zDiff);
        }

        public BlockPos GetGoalPos() => new(x, y, z);

        public override bool Equals(object? o) => o is GoalTwoBlocks g && x == g.x && y == g.y && z == g.z;
        public override int GetHashCode() => (int)BetterBlockPos.LongHash(x, y, z) * 516508351;
        public override string ToString() => $"GoalTwoBlocks{{x={SettingsUtil.MaybeCensor(x)},y={SettingsUtil.MaybeCensor(y)},z={SettingsUtil.MaybeCensor(z)}}}";
    }

    public class GoalGetToBlock : Goal, IGoalRenderPos
    {
        public readonly int x;
        public readonly int y;
        public readonly int z;

        public GoalGetToBlock(BlockPos pos)
        {
            x = pos.GetX();
            y = pos.GetY();
            z = pos.GetZ();
        }

        public BlockPos GetGoalPos() => new(x, y, z);

        public bool IsInGoal(int x, int y, int z)
        {
            int xDiff = x - this.x;
            int yDiff = y - this.y;
            int zDiff = z - this.z;
            return Math.Abs(xDiff) + Math.Abs(yDiff < 0 ? yDiff + 1 : yDiff) + Math.Abs(zDiff) <= 1;
        }

        public double Heuristic(int x, int y, int z)
        {
            int xDiff = x - this.x;
            int yDiff = y - this.y;
            int zDiff = z - this.z;
            return GoalBlock.Calculate(xDiff, yDiff < 0 ? yDiff + 1 : yDiff, zDiff);
        }

        public override bool Equals(object? o) => o is GoalGetToBlock g && x == g.x && y == g.y && z == g.z;
        public override int GetHashCode() => (int)BetterBlockPos.LongHash(x, y, z) * -49639096;
        public override string ToString() => $"GoalGetToBlock{{x={SettingsUtil.MaybeCensor(x)},y={SettingsUtil.MaybeCensor(y)},z={SettingsUtil.MaybeCensor(z)}}}";
    }

    public class GoalComposite : Goal
    {
        private readonly Goal[] goals;

        public GoalComposite(params Goal[] goals) => this.goals = goals;

        public bool IsInGoal(int x, int y, int z)
        {
            foreach (Goal goal in goals)
                if (goal.IsInGoal(x, y, z))
                    return true;
            return false;
        }

        public double Heuristic(int x, int y, int z)
        {
            double min = double.MaxValue;
            foreach (Goal g in goals)
                min = Math.Min(min, g.Heuristic(x, y, z));
            return min;
        }

        public double Heuristic()
        {
            double min = double.MaxValue;
            foreach (Goal g in goals)
                min = Math.Min(min, g.Heuristic());
            return min;
        }

        public override bool Equals(object? o) => o is GoalComposite g && goals.SequenceEqual(g.goals);
        public override int GetHashCode() => goals.Aggregate(0, (h, g) => HashCode.Combine(h, g));
        public override string ToString() => "GoalComposite" + "[" + string.Join(", ", goals.Select(g => g.ToString())) + "]";
        public Goal[] Goals() => goals;
    }

    public class GoalInverted : Goal
    {
        public readonly Goal origin;

        public GoalInverted(Goal origin) => this.origin = origin;

        public bool IsInGoal(int x, int y, int z) => false;
        public double Heuristic(int x, int y, int z) => -origin.Heuristic(x, y, z);
        public double Heuristic() => double.NegativeInfinity;
        public override bool Equals(object? o) => o is GoalInverted g && Equals(origin, g.origin);
        public override int GetHashCode() => origin.GetHashCode() * 495796690;
        public override string ToString() => $"GoalInverted{{{origin}}}";
    }

    public class GoalAxis : Goal
    {
        private static readonly double SQRT_2_OVER_2 = Math.Sqrt(2) / 2;

        public bool IsInGoal(int x, int y, int z)
        {
            return y == BaritoneSettings.AxisHeight && (x == 0 || z == 0 || Math.Abs(x) == Math.Abs(z));
        }

        public double Heuristic(int x0, int y, int z0)
        {
            int x = Math.Abs(x0);
            int z = Math.Abs(z0);
            int shrt = Math.Min(x, z);
            int lng = Math.Max(x, z);
            int diff = lng - shrt;
            double flatAxisDistance = Math.Min(x, Math.Min(z, diff * SQRT_2_OVER_2));
            return flatAxisDistance * BaritoneSettings.CostHeuristic
                   + GoalYLevel.Calculate(BaritoneSettings.AxisHeight, y);
        }

        public override bool Equals(object? o) => o?.GetType() == typeof(GoalAxis);
        public override int GetHashCode() => 201385781;
        public override string ToString() => "GoalAxis";
    }

    public class GoalRunAway : Goal
    {
        private readonly BlockPos[] from;
        private readonly int distanceSq;
        private readonly int? maintainY;

        public GoalRunAway(double distance, params BlockPos[] from) : this(distance, null, from) { }

        public GoalRunAway(double distance, int? maintainY, params BlockPos[] from)
        {
            if (from.Length == 0)
                throw new ArgumentException("Positions to run away from must not be empty");
            this.from = from;
            distanceSq = (int)(distance * distance);
            this.maintainY = maintainY;
        }

        public bool IsInGoal(int x, int y, int z)
        {
            if (maintainY is not null && maintainY != y)
                return false;
            foreach (BlockPos p in from)
            {
                int diffX = x - p.GetX();
                int diffZ = z - p.GetZ();
                int distSq = diffX * diffX + diffZ * diffZ;
                if (distSq < distanceSq)
                    return false;
            }
            return true;
        }

        public double Heuristic(int x, int y, int z)
        {
            double min = double.MaxValue;
            foreach (BlockPos p in from)
            {
                double h = GoalXZ.Calculate(p.GetX() - x, p.GetZ() - z);
                if (h < min)
                    min = h;
            }
            min = -min;
            if (maintainY is not null)
                min = min * 0.6 + GoalYLevel.Calculate(maintainY.Value, y) * 1.5;
            return min;
        }

        public double Heuristic()
        {
            int distance = (int)Math.Ceiling(Math.Sqrt(distanceSq));
            int minX = int.MaxValue;
            int minY = int.MaxValue;
            int minZ = int.MaxValue;
            int maxX = int.MinValue;
            int maxY = int.MinValue;
            int maxZ = int.MinValue;
            foreach (BlockPos p in from)
            {
                minX = Math.Min(minX, p.GetX() - distance);
                minY = Math.Min(minY, p.GetY() - distance);
                minZ = Math.Min(minZ, p.GetZ() - distance);
                maxX = Math.Max(minX, p.GetX() + distance);
                maxY = Math.Max(minY, p.GetY() + distance);
                maxZ = Math.Max(minZ, p.GetZ() + distance);
            }
            var maybeAlwaysInside = new HashSet<double>();
            double minOutside = double.PositiveInfinity;
            for (int x = minX; x <= maxX; x++)
            for (int y = minY; y <= maxY; y++)
            for (int z = minZ; z <= maxZ; z++)
            {
                double h = Heuristic(x, y, z);
                if (h < minOutside && IsInGoal(x, y, z))
                    maybeAlwaysInside.Add(h);
                else
                    minOutside = Math.Min(minOutside, h);
            }
            double maxInside = double.NegativeInfinity;
            foreach (double inside in maybeAlwaysInside)
                if (inside < minOutside)
                    maxInside = Math.Max(maxInside, inside);
            return maxInside;
        }

        public override bool Equals(object? o) => o is GoalRunAway g
            && distanceSq == g.distanceSq
            && from.SequenceEqual(g.from)
            && maintainY == g.maintainY;

        public override int GetHashCode()
        {
            unchecked
            {
                int hash = from.Aggregate(17, (h, p) => HashCode.Combine(h, p));
                hash = hash * 1196803141 + distanceSq;
                hash = hash * -2053788840 + (maintainY ?? 0);
                return hash;
            }
        }

        public override string ToString()
        {
            if (maintainY is not null)
                return $"GoalRunAwayFromMaintainY y={SettingsUtil.MaybeCensor(maintainY.Value)}, [{string.Join(", ", from.Select(p => p.ToString()))}]";
            return "GoalRunAwayFrom" + "[" + string.Join(", ", from.Select(p => p.ToString())) + "]";
        }
    }

    public class GoalStrictDirection : Goal
    {
        public readonly int x;
        public readonly int y;
        public readonly int z;
        public readonly int dx;
        public readonly int dz;

        public GoalStrictDirection(BlockPos origin, BaritoneDirection direction)
        {
            x = origin.GetX();
            y = origin.GetY();
            z = origin.GetZ();
            dx = direction.StepX();
            dz = direction.StepZ();
            if (dx == 0 && dz == 0)
                throw new ArgumentException(direction.ToString());
        }

        public bool IsInGoal(int x, int y, int z) => false;

        public double Heuristic(int x, int y, int z)
        {
            int distanceFromStartInDesiredDirection = (x - this.x) * dx + (z - this.z) * dz;
            int distanceFromStartInIncorrectDirection = Math.Abs((x - this.x) * dz) + Math.Abs((z - this.z) * dx);
            int verticalDistanceFromStart = Math.Abs(y - this.y);
            double heuristic = -distanceFromStartInDesiredDirection * 100;
            heuristic += distanceFromStartInIncorrectDirection * 1000;
            heuristic += verticalDistanceFromStart * 1000;
            return heuristic;
        }

        public double Heuristic() => double.NegativeInfinity;

        public override bool Equals(object? o) => o is GoalStrictDirection g
            && x == g.x && y == g.y && z == g.z && dx == g.dx && dz == g.dz;

        public override int GetHashCode()
        {
            unchecked
            {
                int hash = (int)BetterBlockPos.LongHash(x, y, z);
                hash = hash * 630627507 + dx;
                hash = hash * -283028380 + dz;
                return hash;
            }
        }

        public override string ToString() =>
            $"GoalStrictDirection{{x={SettingsUtil.MaybeCensor(x)}, y={SettingsUtil.MaybeCensor(y)}, z={SettingsUtil.MaybeCensor(z)}, dx={SettingsUtil.MaybeCensor(dx)}, dz={SettingsUtil.MaybeCensor(dz)}}}";
    }
}
