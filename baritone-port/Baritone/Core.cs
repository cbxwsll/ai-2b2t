using System;

namespace Baritone
{
    /// <summary>
    /// Port of Baritone's BetterBlockPos / Minecraft BlockPos subset.
    /// Source: src/api/java/baritone/api/utils/BetterBlockPos.java
    /// and the Minecraft BlockPos/Vec3i API it depends on.
    /// </summary>
    public class BlockPos : IEquatable<BlockPos>
    {
        public readonly int X;
        public readonly int Y;
        public readonly int Z;

        public BlockPos(int x, int y, int z)
        {
            X = x;
            Y = y;
            Z = z;
        }

        public int GetX() => X;
        public int GetY() => Y;
        public int GetZ() => Z;

        public BlockPos Offset(int dx, int dy, int dz) => new(X + dx, Y + dy, Z + dz);
        public BlockPos Offset(BlockPos other) => new(X + other.X, Y + other.Y, Z + other.Z);
        public BlockPos Above() => new(X, Y + 1, Z);
        public BlockPos Above(int n) => new(X, Y + n, Z);
        public BlockPos Below() => new(X, Y - 1, Z);
        public BlockPos Below(int n) => new(X, Y - n, Z);
        public BlockPos North() => new(X, Y, Z - 1);
        public BlockPos South() => new(X, Y, Z + 1);
        public BlockPos East() => new(X + 1, Y, Z);
        public BlockPos West() => new(X - 1, Y, Z);

        public bool Equals(BlockPos? other)
        {
            if (other is null) return false;
            return X == other.X && Y == other.Y && Z == other.Z;
        }

        public override bool Equals(object? obj) => Equals(obj as BlockPos);
        public override int GetHashCode() => HashCode.Combine(X, Y, Z);
        public override string ToString() => $"BlockPos{{x={X}, y={Y}, z={Z}}}";

        public static BlockPos operator +(BlockPos a, BlockPos b) => a.Offset(b);
    }

    public sealed class BetterBlockPos : BlockPos
    {
        public static readonly BetterBlockPos ORIGIN = new(0, 0, 0);

        public readonly int x;
        public readonly int y;
        public readonly int z;

        public BetterBlockPos(int x, int y, int z) : base(x, y, z)
        {
            this.x = x;
            this.y = y;
            this.z = z;
        }

        public BetterBlockPos(double x, double y, double z) : this(Floor(x), Floor(y), Floor(z)) { }
        public BetterBlockPos(BlockPos pos) : this(pos.GetX(), pos.GetY(), pos.GetZ()) { }

        public static BetterBlockPos? From(BlockPos? pos) => pos is null ? null : new BetterBlockPos(pos);

        public new BetterBlockPos Offset(int dx, int dy, int dz) => new(x + dx, y + dy, z + dz);
        public new BetterBlockPos Above() => new(x, y + 1, z);
        public new BetterBlockPos Above(int n) => new(x, y + n, z);
        public new BetterBlockPos Below() => new(x, y - 1, z);
        public new BetterBlockPos Below(int n) => new(x, y - n, z);
        public new BetterBlockPos North() => new(x, y, z - 1);
        public new BetterBlockPos South() => new(x, y, z + 1);
        public new BetterBlockPos East() => new(x + 1, y, z);
        public new BetterBlockPos West() => new(x - 1, y, z);

        public override int GetHashCode() => (int)LongHash(x, y, z);

        public static long LongHash(BetterBlockPos pos) => LongHash(pos.x, pos.y, pos.z);

        public static long LongHash(int x, int y, int z)
        {
            long hash = 3241;
            hash = 3457689L * hash + x;
            hash = 8734625L * hash + y;
            hash = 2873465L * hash + z;
            return hash;
        }

        public override bool Equals(object? o)
        {
            if (o is null) return false;
            if (o is BetterBlockPos oth)
                return oth.x == x && oth.y == y && oth.z == z;
            return base.Equals(o);
        }

        private static int Floor(double value) => (int)Math.Floor(value);
    }

    /// <summary>
    /// Baritone Direction subset (Minecraft Direction step vectors).
    /// </summary>
    public enum BaritoneDirection
    {
        Down, Up, North, South, West, East
    }

    public static class DirectionExtensions
    {
        public static int StepX(this BaritoneDirection d) => d switch
        {
            BaritoneDirection.East => 1,
            BaritoneDirection.West => -1,
            _ => 0
        };

        public static int StepY(this BaritoneDirection d) => d switch
        {
            BaritoneDirection.Up => 1,
            BaritoneDirection.Down => -1,
            _ => 0
        };

        public static int StepZ(this BaritoneDirection d) => d switch
        {
            BaritoneDirection.South => 1,
            BaritoneDirection.North => -1,
            _ => 0
        };
    }

    public readonly record struct Vec3(double X, double Y, double Z);

    /// <summary>
    /// Port of baritone.api.Settings values used by the pathfinder/commands.
    /// Defaults mirror src/api/java/baritone/api/Settings.java.
    /// </summary>
    public static class BaritoneSettings
    {
        public static double CostHeuristic { get; set; } = 3.563;
        public static int AxisHeight { get; set; } = 120;
        public static int PathingMaxChunkBorderFetch { get; set; } = 12;
        public static bool MinimumImprovementRepropagation { get; set; } = true;
        public static bool AllowBreak { get; set; } = false;
        public static bool AllowPlace { get; set; } = true;
        public static bool AllowSprint { get; set; } = true;
        public static bool AllowParkour { get; set; } = false;
        public static bool AllowParkourPlace { get; set; } = false;
        public static bool AllowParkourAscend { get; set; } = false;
        public static bool AssumeWalkOnWater { get; set; } = false;
        public static bool AllowDiagonalDescend { get; set; } = false;
        public static bool AllowDiagonalAscend { get; set; } = false;
        public static bool AllowDownward { get; set; } = true;
        public static int MaxFallHeightNoWater { get; set; } = 3;
        public static int MaxFallHeightBucket { get; set; } = 20;
        public static double BlockPlacementPenalty { get; set; } = 20;
        public static double BlockBreakAdditionalPenalty { get; set; } = 2;
        public static double JumpPenalty { get; set; } = 2;
        public static double WalkOnWaterOnePenalty { get; set; } = 3;
        public static double BacktrackCostFavoringCoefficient { get; set; } = 0.5;
        public static bool AllowPlaceInFluidsSource { get; set; } = false;
        public static bool AllowPlaceInFluidsFlow { get; set; } = false;
        public static bool AllowVines { get; set; } = false;
        public static bool AllowWalkOnBottomSlab { get; set; } = true;
        public static bool CutoffAtLoadBoundary { get; set; } = false;
        public static double PathCutoffFactor { get; set; } = 0.9;
        public static int PathCutoffMinimumLength { get; set; } = 30;
        public static long PrimaryTimeoutMS { get; set; } = 500;
        public static long FailureTimeoutMS { get; set; } = 2000;
        public static bool SlowPath { get; set; } = false;
        public static long SlowPathTimeoutMS { get; set; } = 40000;
    }

    /// <summary>
    /// Port of baritone.api.SettingsUtil helpers used by goal/command ToString.
    /// </summary>
    public static class SettingsUtil
    {
        public static string MaybeCensor(int value) => value.ToString();
        public static string MaybeCensor(double value) => value.ToString();

        // TODO: port settings serialization / all Baritone settings.
    }

    /// <summary>
    /// Port of baritone.api.pathing.movement.ActionCosts.
    /// </summary>
    public static class ActionCosts
    {
        public const double WALK_ONE_BLOCK_COST = 20 / 4.317;
        public const double WALK_ONE_IN_WATER_COST = 20 / 2.2;
        public const double WALK_ONE_OVER_SOUL_SAND_COST = WALK_ONE_BLOCK_COST * 2;
        public const double LADDER_UP_ONE_COST = 20 / 2.35;
        public const double LADDER_DOWN_ONE_COST = 20 / 3.0;
        public const double SNEAK_ONE_BLOCK_COST = 20 / 1.3;
        public const double SPRINT_ONE_BLOCK_COST = 20 / 5.612;
        public const double SPRINT_MULTIPLIER = SPRINT_ONE_BLOCK_COST / WALK_ONE_BLOCK_COST;
        public const double WALK_OFF_BLOCK_COST = WALK_ONE_BLOCK_COST * 0.8;
        public const double CENTER_AFTER_FALL_COST = WALK_ONE_BLOCK_COST - WALK_OFF_BLOCK_COST;
        public const double COST_INF = 1000000;
        public static readonly double[] FALL_N_BLOCKS_COST = GenerateFallNBlocksCost();
        public static readonly double FALL_1_25_BLOCKS_COST = DistanceToTicks(1.25);
        public static readonly double FALL_0_25_BLOCKS_COST = DistanceToTicks(0.25);
        public static readonly double JUMP_ONE_BLOCK_COST = FALL_1_25_BLOCKS_COST - FALL_0_25_BLOCKS_COST;

        private static double[] GenerateFallNBlocksCost()
        {
            double[] costs = new double[4097];
            for (int i = 0; i < 4097; i++)
                costs[i] = DistanceToTicks(i);
            return costs;
        }

        private static double Velocity(int ticks) => (Math.Pow(0.98, ticks) - 1) * -3.92;

        private static double DistanceToTicks(double distance)
        {
            if (distance == 0) return 0;
            double tmpDistance = distance;
            int tickCount = 0;
            while (true)
            {
                double fallDistance = Velocity(tickCount);
                if (tmpDistance <= fallDistance)
                    return tickCount + tmpDistance / fallDistance;
                tmpDistance -= fallDistance;
                tickCount++;
            }
        }
    }
}
