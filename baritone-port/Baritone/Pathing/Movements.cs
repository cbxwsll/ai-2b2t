using System;
using System.Collections.Generic;

namespace Baritone.Pathing
{
    public sealed class MovementTraverse : Movement
    {
        public MovementTraverse(BetterBlockPos src, BetterBlockPos dest)
            : base(src, dest, new[] { dest.Above(), dest }, dest.Below()) { }

        public override double CalculateCost(CalculationContext context) =>
            Cost(context, src.x, src.y, src.z, dest.x, dest.z);

        protected override HashSet<BetterBlockPos> CalculateValidPositions() => new() { src, dest };

        public static double Cost(CalculationContext context, int x, int y, int z, int destX, int destZ)
        {
            BlockState pb0 = context.Get(destX, y + 1, destZ);
            BlockState pb1 = context.Get(destX, y, destZ);
            BlockState destOn = context.Get(destX, y - 1, destZ);
            BlockState srcDown = context.Get(x, y - 1, z);
            bool standingOnABlock = MovementHelper.MustBeSolidToWalkOn(context, x, y - 1, z, srcDown);
            if (MovementHelper.CanWalkOn(context, destX, y - 1, destZ, destOn))
            {
                double wc = ActionCosts.WALK_ONE_BLOCK_COST;
                bool water = false;
                if (MovementHelper.IsWater(pb0) || MovementHelper.IsWater(pb1))
                {
                    wc = context.WaterWalkSpeed;
                    water = true;
                }
                else
                {
                    if (MovementHelper.IsSoulSand(destOn))
                        wc += (ActionCosts.WALK_ONE_OVER_SOUL_SAND_COST - ActionCosts.WALK_ONE_BLOCK_COST) / 2;
                    if (MovementHelper.IsWater(destOn))
                        wc += context.WalkOnWaterOnePenalty;
                    if (MovementHelper.IsSoulSand(srcDown))
                        wc += (ActionCosts.WALK_ONE_OVER_SOUL_SAND_COST - ActionCosts.WALK_ONE_BLOCK_COST) / 2;
                }
                double hardness1 = MovementHelper.GetMiningDurationTicks(context, destX, y, destZ, pb1, false);
                if (hardness1 >= ActionCosts.COST_INF) return ActionCosts.COST_INF;
                double hardness2 = MovementHelper.GetMiningDurationTicks(context, destX, y + 1, destZ, pb0, true);
                if (hardness1 == 0 && hardness2 == 0)
                {
                    if (!water && context.CanSprint)
                        wc *= ActionCosts.SPRINT_MULTIPLIER;
                    return wc;
                }
                if (MovementHelper.IsLadder(srcDown))
                {
                    hardness1 *= 5;
                    hardness2 *= 5;
                }
                return wc + hardness1 + hardness2;
            }

            // Bridge: need to place a block at dest.below.
            if (MovementHelper.IsLadder(srcDown))
                return ActionCosts.COST_INF;
            if (MovementHelper.IsReplaceable(destX, y - 1, destZ, destOn, context.Bsi))
            {
                bool throughWater = MovementHelper.IsWater(pb0) || MovementHelper.IsWater(pb1);
                if (MovementHelper.IsWater(destOn) && throughWater)
                    return ActionCosts.COST_INF;
                double placeCost = context.CostOfPlacingAt(destX, y - 1, destZ, destOn);
                if (placeCost >= ActionCosts.COST_INF)
                    return ActionCosts.COST_INF;
                double hardness1 = MovementHelper.GetMiningDurationTicks(context, destX, y, destZ, pb1, false);
                if (hardness1 >= ActionCosts.COST_INF) return ActionCosts.COST_INF;
                double hardness2 = MovementHelper.GetMiningDurationTicks(context, destX, y + 1, destZ, pb0, true);
                double wc = throughWater ? context.WaterWalkSpeed : ActionCosts.WALK_ONE_BLOCK_COST;
                foreach (BaritoneDirection dir in Movement.HORIZONTALS_BUT_ALSO_DOWN_____SO_EVERY_DIRECTION_EXCEPT_UP)
                {
                    int ax = destX + dir.StepX();
                    int ay = y - 1 + dir.StepY();
                    int az = destZ + dir.StepZ();
                    if (ax == x && az == z)
                        continue;
                    if (MovementHelper.CanPlaceAgainst(context.Bsi, ax, ay, az))
                        return wc + placeCost + hardness1 + hardness2;
                }
                if (MovementHelper.IsSoulSand(srcDown) || (srcDown.IsSlab && !srcDown.IsDoubleSlab))
                    return ActionCosts.COST_INF;
                if (!standingOnABlock)
                    return ActionCosts.COST_INF;
                BlockState blockSrc = context.Get(x, y, z);
                if ((blockSrc.Name == "LilyPad" || MovementHelper.IsCarpet(blockSrc)) && srcDown.IsLiquid)
                    return ActionCosts.COST_INF;
                wc *= ActionCosts.SNEAK_ONE_BLOCK_COST / ActionCosts.WALK_ONE_BLOCK_COST;
                return wc + placeCost + hardness1 + hardness2;
            }
            return ActionCosts.COST_INF;
        }
    }

    public sealed class MovementAscend : Movement
    {
        public MovementAscend(BetterBlockPos src, BetterBlockPos dest)
            : base(src, dest, new[] { dest, src.Above(2), dest.Above() }, dest.Below()) { }

        public override double CalculateCost(CalculationContext context) =>
            Cost(context, src.x, src.y, src.z, dest.x, dest.z);

        protected override HashSet<BetterBlockPos> CalculateValidPositions()
        {
            var prior = new BetterBlockPos(src.X - (dest.X - src.X), src.Y + 1, src.Z - (dest.Z - src.Z));
            return new HashSet<BetterBlockPos> { src, src.Above(), dest, prior, prior.Above() };
        }

        public static double Cost(CalculationContext context, int x, int y, int z, int destX, int destZ)
        {
            BlockState toPlace = context.Get(destX, y, destZ);
            double additionalPlacementCost = 0;
            if (!MovementHelper.CanWalkOn(context, destX, y, destZ, toPlace))
            {
                additionalPlacementCost = context.CostOfPlacingAt(destX, y, destZ, toPlace);
                if (additionalPlacementCost >= ActionCosts.COST_INF)
                    return ActionCosts.COST_INF;
                if (!MovementHelper.IsReplaceable(destX, y, destZ, toPlace, context.Bsi))
                    return ActionCosts.COST_INF;
                bool foundPlaceOption = false;
                foreach (BaritoneDirection dir in Movement.HORIZONTALS_BUT_ALSO_DOWN_____SO_EVERY_DIRECTION_EXCEPT_UP)
                {
                    int ax = destX + dir.StepX();
                    int ay = y + dir.StepY();
                    int az = destZ + dir.StepZ();
                    if (ax == x && az == z) continue;
                    if (MovementHelper.CanPlaceAgainst(context.Bsi, ax, ay, az))
                    {
                        foundPlaceOption = true;
                        break;
                    }
                }
                if (!foundPlaceOption) return ActionCosts.COST_INF;
            }

            BlockState srcUp2 = context.Get(x, y + 2, z);
            if (MovementHelper.IsFalling(context.Get(x, y + 3, z))
                && (MovementHelper.CanWalkThrough(context, x, y + 1, z) || !MovementHelper.IsFalling(srcUp2)))
                return ActionCosts.COST_INF;

            BlockState srcDown = context.Get(x, y - 1, z);
            if (MovementHelper.IsLadder(srcDown))
                return ActionCosts.COST_INF;
            bool jumpingFromBottomSlab = MovementHelper.IsBottomSlab(srcDown);
            bool jumpingToBottomSlab = MovementHelper.IsBottomSlab(toPlace);
            if (jumpingFromBottomSlab && !jumpingToBottomSlab)
                return ActionCosts.COST_INF;

            double walk;
            if (jumpingToBottomSlab)
            {
                if (jumpingFromBottomSlab)
                {
                    walk = Math.Max(ActionCosts.JUMP_ONE_BLOCK_COST, ActionCosts.WALK_ONE_BLOCK_COST);
                    walk += context.JumpPenalty;
                }
                else
                {
                    walk = ActionCosts.WALK_ONE_BLOCK_COST;
                }
            }
            else
            {
                walk = MovementHelper.IsSoulSand(toPlace)
                    ? ActionCosts.WALK_ONE_OVER_SOUL_SAND_COST
                    : Math.Max(ActionCosts.JUMP_ONE_BLOCK_COST, ActionCosts.WALK_ONE_BLOCK_COST);
                walk += context.JumpPenalty;
            }

            double totalCost = walk + additionalPlacementCost;
            totalCost += MovementHelper.GetMiningDurationTicks(context, x, y + 2, z, srcUp2, false);
            if (totalCost >= ActionCosts.COST_INF) return ActionCosts.COST_INF;
            totalCost += MovementHelper.GetMiningDurationTicks(context, x, y + 1, z, false);
            if (totalCost >= ActionCosts.COST_INF) return ActionCosts.COST_INF;
            totalCost += MovementHelper.GetMiningDurationTicks(context, destX, y + 1, destZ, true);
            if (totalCost >= ActionCosts.COST_INF) return ActionCosts.COST_INF;
            return totalCost;
        }
    }

    public sealed class MovementDownward : Movement
    {
        public MovementDownward(BetterBlockPos src, BetterBlockPos dest)
            : base(src, dest, new[] { dest }) { }

        public override double CalculateCost(CalculationContext context) =>
            Cost(context, src.x, src.y, src.z);

        protected override HashSet<BetterBlockPos> CalculateValidPositions() => new() { src, dest };

        public static double Cost(CalculationContext context, int x, int y, int z)
        {
            if (!context.AllowDownward)
                return ActionCosts.COST_INF;
            if (!MovementHelper.CanWalkOn(context, x, y - 2, z))
                return ActionCosts.COST_INF;
            BlockState down = context.Get(x, y - 1, z);
            if (MovementHelper.IsLadder(down))
                return ActionCosts.LADDER_DOWN_ONE_COST;
            return ActionCosts.FALL_N_BLOCKS_COST[1]
                   + MovementHelper.GetMiningDurationTicks(context, x, y - 1, z, down, false);
        }
    }

    public sealed class MovementPillar : Movement
    {
        public MovementPillar(BetterBlockPos src, BetterBlockPos dest)
            : base(src, dest, new[] { src.Above(2) }, src) { }

        public override double CalculateCost(CalculationContext context) => Cost(context, src.x, src.y, src.z);

        protected override HashSet<BetterBlockPos> CalculateValidPositions() => new() { src, dest };

        public static double Cost(CalculationContext context, int x, int y, int z)
        {
            BlockState fromState = context.Get(x, y, z);
            bool ladder = MovementHelper.IsLadder(fromState);
            BlockState fromDown = context.Get(x, y - 1, z);
            if (!ladder)
            {
                if (MovementHelper.IsLadder(fromDown))
                    return ActionCosts.COST_INF;
                if (fromDown.IsSlab && fromDown.IsBottomSlab)
                    return ActionCosts.COST_INF;
            }
            if (MovementHelper.IsVine(fromState) && !HasAgainst(context, x, y, z))
                return ActionCosts.COST_INF;
            BlockState toBreak = context.Get(x, y + 2, z);
            if (toBreak.IsFenceGate)
                return ActionCosts.COST_INF;
            if (MovementHelper.IsWater(toBreak) && MovementHelper.IsWater(fromState))
            {
                BlockState srcUp = context.Get(x, y + 1, z);
                if (MovementHelper.IsWater(srcUp))
                    return ActionCosts.LADDER_UP_ONE_COST;
            }
            double placeCost = 0;
            if (!ladder)
            {
                placeCost = context.CostOfPlacingAt(x, y, z, fromState);
                if (placeCost >= ActionCosts.COST_INF)
                    return ActionCosts.COST_INF;
                if (fromDown.IsAir)
                    placeCost += 0.1;
            }
            if ((MovementHelper.IsLiquid(fromState) && !MovementHelper.CanPlaceAgainst(context.Bsi, x, y - 1, z, fromDown))
                || (MovementHelper.IsLiquid(fromDown) && context.AssumeWalkOnWater))
                return ActionCosts.COST_INF;
            if ((fromState.Name == "LilyPad" || MovementHelper.IsCarpet(fromState)) && fromDown.IsLiquid)
                return ActionCosts.COST_INF;
            double hardness = MovementHelper.GetMiningDurationTicks(context, x, y + 2, z, toBreak, true);
            if (hardness >= ActionCosts.COST_INF)
                return ActionCosts.COST_INF;
            if (hardness != 0)
            {
                if (MovementHelper.IsLadder(toBreak))
                    hardness = 0;
                else if (MovementHelper.IsFalling(context.Get(x, y + 3, z)))
                {
                    BlockState srcUp = context.Get(x, y + 1, z);
                    if (!MovementHelper.IsFalling(toBreak) || !MovementHelper.IsFalling(srcUp))
                        return ActionCosts.COST_INF;
                }
            }
            return ladder
                ? ActionCosts.LADDER_UP_ONE_COST + hardness * 5
                : ActionCosts.JUMP_ONE_BLOCK_COST + placeCost + context.JumpPenalty + hardness;
        }

        public static bool HasAgainst(CalculationContext context, int x, int y, int z)
        {
            return MovementHelper.IsBlockNormalCube(context.Get(x + 1, y, z))
                   || MovementHelper.IsBlockNormalCube(context.Get(x - 1, y, z))
                   || MovementHelper.IsBlockNormalCube(context.Get(x, y, z + 1))
                   || MovementHelper.IsBlockNormalCube(context.Get(x, y, z - 1));
        }
    }

    public sealed class MovementDescend : Movement
    {
        public MovementDescend(BetterBlockPos src, BetterBlockPos dest)
            : base(src, dest, new[] { dest.Above(2), dest.Above(), dest }, dest.Below()) { }

        public override double CalculateCost(CalculationContext context)
        {
            var result = new MutableMoveResult();
            Cost(context, src.x, src.y, src.z, dest.x, dest.z, result);
            if (result.y != dest.y)
                return ActionCosts.COST_INF;
            return result.cost;
        }

        protected override HashSet<BetterBlockPos> CalculateValidPositions() =>
            new() { src, dest.Above(), dest };

        public static void Cost(CalculationContext context, int x, int y, int z, int destX, int destZ, MutableMoveResult res)
        {
            double totalCost = 0;
            BlockState destDown = context.Get(destX, y - 1, destZ);
            totalCost += MovementHelper.GetMiningDurationTicks(context, destX, y - 1, destZ, destDown, false);
            if (totalCost >= ActionCosts.COST_INF) return;
            totalCost += MovementHelper.GetMiningDurationTicks(context, destX, y, destZ, false);
            if (totalCost >= ActionCosts.COST_INF) return;
            totalCost += MovementHelper.GetMiningDurationTicks(context, destX, y + 1, destZ, true);
            if (totalCost >= ActionCosts.COST_INF) return;

            BlockState fromDown = context.Get(x, y - 1, z);
            if (MovementHelper.IsLadder(fromDown)) return;

            BlockState below = context.Get(destX, y - 2, destZ);
            if (!MovementHelper.CanWalkOn(context, destX, y - 2, destZ, below))
            {
                DynamicFallCost(context, x, y, z, destX, destZ, totalCost, below, res);
                return;
            }
            if (MovementHelper.IsLadder(destDown)) return;

            double walk = ActionCosts.WALK_OFF_BLOCK_COST;
            if (MovementHelper.IsSoulSand(fromDown))
                walk *= ActionCosts.WALK_ONE_OVER_SOUL_SAND_COST / ActionCosts.WALK_ONE_BLOCK_COST;
            totalCost += walk + Math.Max(ActionCosts.FALL_N_BLOCKS_COST[1], ActionCosts.CENTER_AFTER_FALL_COST);
            res.x = destX;
            res.y = y - 1;
            res.z = destZ;
            res.cost = totalCost;
        }

        public static bool DynamicFallCost(CalculationContext context, int x, int y, int z, int destX, int destZ,
            double frontBreak, BlockState below, MutableMoveResult res)
        {
            if (frontBreak != 0 && MovementHelper.IsFalling(context.Get(destX, y + 2, destZ)))
                return false;
            if (!MovementHelper.CanWalkThrough(context, destX, y - 2, destZ, below))
                return false;
            double costSoFar = 0;
            int effectiveStartHeight = y;
            for (int fallHeight = 3; ; fallHeight++)
            {
                int newY = y - fallHeight;
                if (newY < context.World.MinY)
                    return false;
                bool reachedMinimum = fallHeight >= context.MinFallHeight;
                BlockState ontoBlock = context.Get(destX, newY, destZ);
                int unprotectedFallHeight = fallHeight - (y - effectiveStartHeight);
                double tentativeCost = ActionCosts.WALK_OFF_BLOCK_COST
                                       + ActionCosts.FALL_N_BLOCKS_COST[Math.Min(unprotectedFallHeight, ActionCosts.FALL_N_BLOCKS_COST.Length - 1)]
                                       + frontBreak + costSoFar;
                if (reachedMinimum && MovementHelper.IsWater(ontoBlock))
                {
                    if (!MovementHelper.CanWalkThrough(context, destX, newY, destZ, ontoBlock))
                        return false;
                    if (context.AssumeWalkOnWater)
                        return false;
                    if (MovementHelper.IsFlowing(destX, newY, destZ, ontoBlock, context.Bsi))
                        return false;
                    if (!MovementHelper.CanWalkOn(context, destX, newY - 1, destZ))
                        return false;
                    res.x = destX; res.y = newY; res.z = destZ; res.cost = tentativeCost;
                    return false;
                }
                if (reachedMinimum && context.AllowFallIntoLava && MovementHelper.IsLava(ontoBlock))
                {
                    res.x = destX; res.y = newY; res.z = destZ; res.cost = tentativeCost;
                    return false;
                }
                if (unprotectedFallHeight <= 11 && MovementHelper.IsLadder(ontoBlock))
                {
                    costSoFar += ActionCosts.FALL_N_BLOCKS_COST[unprotectedFallHeight - 1];
                    costSoFar += ActionCosts.LADDER_DOWN_ONE_COST;
                    effectiveStartHeight = newY;
                    continue;
                }
                if (MovementHelper.CanWalkThrough(context, destX, newY, destZ, ontoBlock))
                    continue;
                if (!MovementHelper.CanWalkOn(context, destX, newY, destZ, ontoBlock))
                    return false;
                if (MovementHelper.IsBottomSlab(ontoBlock))
                    return false;
                if (reachedMinimum && unprotectedFallHeight <= context.MaxFallHeightNoWater + 1)
                {
                    res.x = destX; res.y = newY + 1; res.z = destZ; res.cost = tentativeCost;
                    return false;
                }
                return false;
            }
        }
    }

    public sealed class MovementFall : Movement
    {
        public MovementFall(BetterBlockPos src, BetterBlockPos dest)
            : base(src, dest, BuildPositionsToBreak(src, dest)) { }

        public override double CalculateCost(CalculationContext context)
        {
            var result = new MutableMoveResult();
            MovementDescend.Cost(context, src.x, src.y, src.z, dest.x, dest.z, result);
            return result.y != dest.y ? ActionCosts.COST_INF : result.cost;
        }

        protected override HashSet<BetterBlockPos> CalculateValidPositions()
        {
            var set = new HashSet<BetterBlockPos> { src };
            for (int y = src.y - dest.y; y >= 0; y--)
                set.Add(dest.Above(y));
            return set;
        }

        private static BetterBlockPos[] BuildPositionsToBreak(BetterBlockPos src, BetterBlockPos dest)
        {
            int diffX = src.X - dest.X;
            int diffZ = src.Z - dest.Z;
            int diffY = src.Y - dest.Y;
            var list = new List<BetterBlockPos>();
            for (int i = 0; i < Math.Abs(diffX); i++)
                list.Add(src.Offset(diffX > 0 ? -i - 1 : i + 1, 0, 0));
            for (int i = 0; i < Math.Abs(diffZ); i++)
                list.Add(src.Offset(0, 0, diffZ > 0 ? -i - 1 : i + 1).Offset(diffX > 0 ? -Math.Abs(diffX) : Math.Abs(diffX), 0, 0));
            for (int i = 0; i < diffY; i++)
                list.Add(dest.Offset(0, i + 1, 0));
            return list.ToArray();
        }
    }
}
