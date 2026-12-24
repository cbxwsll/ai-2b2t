using System;
using System.Collections.Generic;

namespace Baritone.Pathing
{
    public enum Moves
    {
        DOWNWARD,
        PILLAR,
        TRAVERSE_NORTH,
        TRAVERSE_SOUTH,
        TRAVERSE_EAST,
        TRAVERSE_WEST,
        ASCEND_NORTH,
        ASCEND_SOUTH,
        ASCEND_EAST,
        ASCEND_WEST,
        DESCEND_EAST,
        DESCEND_WEST,
        DESCEND_NORTH,
        DESCEND_SOUTH,
        DIAGONAL_NORTHEAST,
        DIAGONAL_NORTHWEST,
        DIAGONAL_SOUTHEAST,
        DIAGONAL_SOUTHWEST,
        PARKOUR_NORTH,
        PARKOUR_SOUTH,
        PARKOUR_EAST,
        PARKOUR_WEST
    }

    /// <summary>
    /// Port of baritone.pathing.movement.Moves. The enum + dispatch mirrors
    /// the original; each movement entry keeps its original x/y/z offset and
    /// dynamic flags.
    /// </summary>
    public static class MoveDefs
    {
        public static readonly Moves[] All = (Moves[])Enum.GetValues(typeof(Moves));

        public static (int x, int y, int z, bool dynamicXZ, bool dynamicY) Offset(Moves move) => move switch
        {
            Moves.DOWNWARD => (0, -1, 0, false, false),
            Moves.PILLAR => (0, 1, 0, false, false),
            Moves.TRAVERSE_NORTH => (0, 0, -1, false, false),
            Moves.TRAVERSE_SOUTH => (0, 0, 1, false, false),
            Moves.TRAVERSE_EAST => (1, 0, 0, false, false),
            Moves.TRAVERSE_WEST => (-1, 0, 0, false, false),
            Moves.ASCEND_NORTH => (0, 1, -1, false, false),
            Moves.ASCEND_SOUTH => (0, 1, 1, false, false),
            Moves.ASCEND_EAST => (1, 1, 0, false, false),
            Moves.ASCEND_WEST => (-1, 1, 0, false, false),
            Moves.DESCEND_EAST => (1, -1, 0, false, true),
            Moves.DESCEND_WEST => (-1, -1, 0, false, true),
            Moves.DESCEND_NORTH => (0, -1, -1, false, true),
            Moves.DESCEND_SOUTH => (0, -1, 1, false, true),
            Moves.DIAGONAL_NORTHEAST => (1, 0, -1, false, true),
            Moves.DIAGONAL_NORTHWEST => (-1, 0, -1, false, true),
            Moves.DIAGONAL_SOUTHEAST => (1, 0, 1, false, true),
            Moves.DIAGONAL_SOUTHWEST => (-1, 0, 1, false, true),
            Moves.PARKOUR_NORTH => (0, 0, -4, true, true),
            Moves.PARKOUR_SOUTH => (0, 0, 4, true, true),
            Moves.PARKOUR_EAST => (4, 0, 0, true, true),
            Moves.PARKOUR_WEST => (-4, 0, 0, true, true),
            _ => throw new ArgumentOutOfRangeException(nameof(move))
        };

        public static void Apply(CalculationContext context, Moves move, int x, int y, int z, MutableMoveResult result)
        {
            var (ox, oy, oz, dynamicXZ, dynamicY) = Offset(move);
            switch (move)
            {
                case Moves.DOWNWARD:
                case Moves.PILLAR:
                case Moves.TRAVERSE_NORTH:
                case Moves.TRAVERSE_SOUTH:
                case Moves.TRAVERSE_EAST:
                case Moves.TRAVERSE_WEST:
                case Moves.ASCEND_NORTH:
                case Moves.ASCEND_SOUTH:
                case Moves.ASCEND_EAST:
                case Moves.ASCEND_WEST:
                    result.x = x + ox;
                    result.y = y + oy;
                    result.z = z + oz;
                    result.cost = Cost(context, move, x, y, z);
                    return;
                case Moves.DESCEND_EAST:
                    MovementDescend.Cost(context, x, y, z, x + 1, z, result);
                    return;
                case Moves.DESCEND_WEST:
                    MovementDescend.Cost(context, x, y, z, x - 1, z, result);
                    return;
                case Moves.DESCEND_NORTH:
                    MovementDescend.Cost(context, x, y, z, x, z - 1, result);
                    return;
                case Moves.DESCEND_SOUTH:
                    MovementDescend.Cost(context, x, y, z, x, z + 1, result);
                    return;
                case Moves.DIAGONAL_NORTHEAST:
                    MovementDiagonal.Cost(context, x, y, z, x + 1, z - 1, result);
                    return;
                case Moves.DIAGONAL_NORTHWEST:
                    MovementDiagonal.Cost(context, x, y, z, x - 1, z - 1, result);
                    return;
                case Moves.DIAGONAL_SOUTHEAST:
                    MovementDiagonal.Cost(context, x, y, z, x + 1, z + 1, result);
                    return;
                case Moves.DIAGONAL_SOUTHWEST:
                    MovementDiagonal.Cost(context, x, y, z, x - 1, z + 1, result);
                    return;
                case Moves.PARKOUR_NORTH:
                    MovementParkour.Cost(context, x, y, z, x, z - 4, result);
                    return;
                case Moves.PARKOUR_SOUTH:
                    MovementParkour.Cost(context, x, y, z, x, z + 4, result);
                    return;
                case Moves.PARKOUR_EAST:
                    MovementParkour.Cost(context, x, y, z, x + 4, z, result);
                    return;
                case Moves.PARKOUR_WEST:
                    MovementParkour.Cost(context, x, y, z, x - 4, z, result);
                    return;
            }
        }

        public static double Cost(CalculationContext context, Moves move, int x, int y, int z) => move switch
        {
            Moves.DOWNWARD => MovementDownward.Cost(context, x, y, z),
            Moves.PILLAR => MovementPillar.Cost(context, x, y, z),
            Moves.TRAVERSE_NORTH => MovementTraverse.Cost(context, x, y, z, x, z - 1),
            Moves.TRAVERSE_SOUTH => MovementTraverse.Cost(context, x, y, z, x, z + 1),
            Moves.TRAVERSE_EAST => MovementTraverse.Cost(context, x, y, z, x + 1, z),
            Moves.TRAVERSE_WEST => MovementTraverse.Cost(context, x, y, z, x - 1, z),
            Moves.ASCEND_NORTH => MovementAscend.Cost(context, x, y, z, x, z - 1),
            Moves.ASCEND_SOUTH => MovementAscend.Cost(context, x, y, z, x, z + 1),
            Moves.ASCEND_EAST => MovementAscend.Cost(context, x, y, z, x + 1, z),
            Moves.ASCEND_WEST => MovementAscend.Cost(context, x, y, z, x - 1, z),
            _ => ActionCosts.COST_INF
        };

        public static Movement Apply0(CalculationContext context, Moves move, BetterBlockPos src)
        {
            return move switch
            {
                Moves.DOWNWARD => new MovementDownward(src, src.Below()),
                Moves.PILLAR => new MovementPillar(src, src.Above()),
                Moves.TRAVERSE_NORTH => new MovementTraverse(src, src.North()),
                Moves.TRAVERSE_SOUTH => new MovementTraverse(src, src.South()),
                Moves.TRAVERSE_EAST => new MovementTraverse(src, src.East()),
                Moves.TRAVERSE_WEST => new MovementTraverse(src, src.West()),
                Moves.ASCEND_NORTH => new MovementAscend(src, new BetterBlockPos(src.x, src.y + 1, src.z - 1)),
                Moves.ASCEND_SOUTH => new MovementAscend(src, new BetterBlockPos(src.x, src.y + 1, src.z + 1)),
                Moves.ASCEND_EAST => new MovementAscend(src, new BetterBlockPos(src.x + 1, src.y + 1, src.z)),
                Moves.ASCEND_WEST => new MovementAscend(src, new BetterBlockPos(src.x - 1, src.y + 1, src.z)),
                Moves.DESCEND_EAST or Moves.DESCEND_WEST or Moves.DESCEND_NORTH or Moves.DESCEND_SOUTH => DescendApply(context, move, src),
                Moves.DIAGONAL_NORTHEAST => new MovementDiagonal(src, new BetterBlockPos(src.x + 1, src.y, src.z - 1)),
                Moves.DIAGONAL_NORTHWEST => new MovementDiagonal(src, new BetterBlockPos(src.x - 1, src.y, src.z - 1)),
                Moves.DIAGONAL_SOUTHEAST => new MovementDiagonal(src, new BetterBlockPos(src.x + 1, src.y, src.z + 1)),
                Moves.DIAGONAL_SOUTHWEST => new MovementDiagonal(src, new BetterBlockPos(src.x - 1, src.y, src.z + 1)),
                Moves.PARKOUR_NORTH => new MovementParkour(src, new BetterBlockPos(src.x, src.y, src.z - 4)),
                Moves.PARKOUR_SOUTH => new MovementParkour(src, new BetterBlockPos(src.x, src.y, src.z + 4)),
                Moves.PARKOUR_EAST => new MovementParkour(src, new BetterBlockPos(src.x + 4, src.y, src.z)),
                Moves.PARKOUR_WEST => new MovementParkour(src, new BetterBlockPos(src.x - 4, src.y, src.z)),
                _ => throw new ArgumentOutOfRangeException(nameof(move))
            };
        }

        private static Movement DescendApply(CalculationContext context, Moves move, BetterBlockPos src)
        {
            var res = new MutableMoveResult();
            Apply(context, move, src.x, src.y, src.z, res);
            var dest = new BetterBlockPos(res.x, res.y, res.z);
            return res.y == src.y - 1
                ? new MovementDescend(src, dest)
                : new MovementFall(src, dest);
        }
    }

    /// <summary>Placeholder for MovementDiagonal; cost is filled in next round.</summary>
    public sealed class MovementDiagonal : Movement
    {
        public MovementDiagonal(BetterBlockPos src, BetterBlockPos dest) : base(src, dest, Array.Empty<BetterBlockPos>()) { }
        public override double CalculateCost(CalculationContext context) => ActionCosts.COST_INF;
        protected override HashSet<BetterBlockPos> CalculateValidPositions() => new() { src, dest };
        public static void Cost(CalculationContext context, int x, int y, int z, int destX, int destZ, MutableMoveResult res) { }
    }

    /// <summary>Placeholder for MovementParkour; cost is filled in next round.</summary>
    public sealed class MovementParkour : Movement
    {
        public MovementParkour(BetterBlockPos src, BetterBlockPos dest) : base(src, dest, Array.Empty<BetterBlockPos>()) { }
        public override double CalculateCost(CalculationContext context) => ActionCosts.COST_INF;
        protected override HashSet<BetterBlockPos> CalculateValidPositions() => new() { src, dest };
        public static void Cost(CalculationContext context, int x, int y, int z, int destX, int destZ, MutableMoveResult res) { }
    }
}
