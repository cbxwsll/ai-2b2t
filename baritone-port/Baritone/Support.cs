using System;
using System.Collections.Generic;
using Baritone.Goals;

namespace Baritone.Pathing
{
    /// <summary>
    /// Port of baritone.api.pathing.movement.MovementStatus.
    /// </summary>
    public enum MovementStatus
    {
        PREPPING,
        WAITING,
        RUNNING,
        SUCCESS,
        UNREACHABLE,
        FAILED,
        CANCELED
    }

    public static class MovementStatusExtensions
    {
        public static bool IsComplete(this MovementStatus status) => status is
            MovementStatus.SUCCESS or MovementStatus.UNREACHABLE or MovementStatus.FAILED or MovementStatus.CANCELED;
    }

    /// <summary>
    /// Port of baritone.api.utils.input.Input.
    /// </summary>
    public enum Input
    {
        MOVE_FORWARD,
        MOVE_BACK,
        MOVE_LEFT,
        MOVE_RIGHT,
        CLICK_LEFT,
        CLICK_RIGHT,
        JUMP,
        SNEAK,
        SPRINT
    }

    /// <summary>
    /// Port of baritone.api.pathing.movement.IMovement.
    /// </summary>
    public interface IMovement
    {
        double GetCost();
        MovementStatus Update();
        void Reset();
        void ResetBlockCache();
        bool SafeToCancel();
        bool CalculatedWhileLoaded();
        BetterBlockPos GetSrc();
        BetterBlockPos GetDest();
        BlockPos GetDirection();
    }

    /// <summary>
    /// Port of baritone.api.pathing.calc.IPath.
    /// Source: src/api/java/baritone/api/pathing/calc/IPath.java
    /// </summary>
    public interface IPath
    {
        List<IMovement> Movements();
        List<BetterBlockPos> Positions();

        IPath PostProcess() => throw new NotSupportedException();
        int Length() => Positions().Count;
        Goal GetGoal();
        int GetNumNodesConsidered();
        BetterBlockPos GetSrc() => Positions()[0];
        BetterBlockPos GetDest() => Positions()[^1];

        double TicksRemainingFrom(int pathPosition)
        {
            double sum = 0;
            List<IMovement> movements = Movements();
            for (int i = pathPosition; i < movements.Count; i++)
                sum += movements[i].GetCost();
            return sum;
        }

        IPath CutoffAtLoadedChunks(object bsi) => throw new NotSupportedException();
        IPath StaticCutoff(Goal destination) => throw new NotSupportedException();

        void SanityCheck()
        {
            List<BetterBlockPos> path = Positions();
            List<IMovement> movements = Movements();
            if (!GetSrc().Equals(path[0]))
                throw new InvalidOperationException("Start node does not equal first path element");
            if (!GetDest().Equals(path[^1]))
                throw new InvalidOperationException("End node does not equal last path element");
            if (path.Count != movements.Count + 1)
                throw new InvalidOperationException("Size of path array is unexpected");
            var seenSoFar = new HashSet<BetterBlockPos>();
            for (int i = 0; i < path.Count - 1; i++)
            {
                BetterBlockPos src = path[i];
                BetterBlockPos dest = path[i + 1];
                IMovement movement = movements[i];
                if (!src.Equals(movement.GetSrc()))
                    throw new InvalidOperationException("Path source is not equal to the movement source");
                if (!dest.Equals(movement.GetDest()))
                    throw new InvalidOperationException("Path destination is not equal to the movement destination");
                if (seenSoFar.Contains(src))
                    throw new InvalidOperationException("Path doubles back on itself, making a loop");
                seenSoFar.Add(src);
            }
        }
    }

    public sealed class PathCalculationResult
    {
        public IPath? Path { get; }
        public Type ResultType { get; }

        public PathCalculationResult(Type type, IPath? path = null)
        {
            ResultType = type;
            Path = path;
        }

        public IPath? GetPath() => Path;
        public Type GetResultType() => ResultType;

        public enum Type
        {
            SUCCESS_TO_GOAL,
            SUCCESS_SEGMENT,
            FAILURE,
            CANCELLATION,
            EXCEPTION
        }
    }

    public sealed class MutableMoveResult
    {
        public int x;
        public int y;
        public int z;
        public double cost;

        public MutableMoveResult() => Reset();

        public void Reset()
        {
            x = 0;
            y = 0;
            z = 0;
            cost = ActionCosts.COST_INF;
        }
    }

    /// <summary>
    /// Port of baritone.utils.pathing.BetterWorldBorder without a live
    /// Minecraft WorldBorder: defaults to the vanilla +/-3e7 border and can be
    /// configured by the adapter.
    /// </summary>
    public sealed class BetterWorldBorder
    {
        private readonly double minX;
        private readonly double maxX;
        private readonly double minZ;
        private readonly double maxZ;

        public BetterWorldBorder(double minX = -2.9999999E7, double maxX = 2.9999999E7,
            double minZ = -2.9999999E7, double maxZ = 2.9999999E7)
        {
            this.minX = minX;
            this.maxX = maxX;
            this.minZ = minZ;
            this.maxZ = maxZ;
        }

        public bool EntirelyContains(int x, int z) =>
            x + 1 > minX && x < maxX && z + 1 > minZ && z < maxZ;

        public bool CanPlaceAt(int x, int z) =>
            x > minX && x + 1 < maxX && z > minZ && z + 1 < maxZ;
    }
}
