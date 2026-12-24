using Baritone;
using Baritone.Goals;
using Baritone.Pathing;
using BaritonePort;

static void Check(bool ok, string what)
{
    Console.WriteLine((ok ? "PASS " : "FAIL ") + what);
    if (!ok) Environment.ExitCode = 1;
}

// GoalBlock: in-goal and heuristic zero at the goal.
var gb = new GoalBlock(0, 64, 0);
Check(gb.IsInGoal(0, 64, 0), "GoalBlock.IsInGoal at goal");
Check(Math.Abs(gb.Heuristic(0, 64, 0)) < 1e-9, "GoalBlock.Heuristic zero at goal");
Check(gb.Heuristic(10, 64, 0) > 0, "GoalBlock.Heuristic positive away");

// GoalXZ: diagonal + straight distance, original heuristic formula.
var gx = new GoalXZ(10, 10);
Check(gx.IsInGoal(10, -55, 10), "GoalXZ ignores Y");
Check(Math.Abs(gx.Heuristic(11, 0, 11) - Math.Sqrt(2) * BaritoneSettings.CostHeuristic) < 1e-9, "GoalXZ diagonal cost");

// GoalYLevel cost comes from ActionCosts, same as Baritone.
Check(new GoalYLevel(120).IsInGoal(0, 120, 0), "GoalYLevel.IsInGoal");
var yl = new GoalYLevel(120);
Check(yl.Heuristic(0, 119, 0) > 0, "GoalYLevel ascend heuristic positive");
Check(yl.Heuristic(0, 121, 0) > 0, "GoalYLevel descend heuristic positive");

// GoalNear range and GoalTwoBlocks/GoalGetToBlock adjacency behaviour.
var gn = new GoalNear(new BlockPos(5, 70, 5), 2);
Check(gn.IsInGoal(7, 70, 5), "GoalNear range inclusive");
Check(!gn.IsInGoal(8, 70, 5), "GoalNear outside range");
Check(new GoalTwoBlocks(5, 70, 5).IsInGoal(5, 69, 5), "GoalTwoBlocks accepts y-1");
Check(new GoalGetToBlock(new BlockPos(5, 70, 5)).IsInGoal(5, 69, 5), "GoalGetToBlock accepts below");
Check(new GoalGetToBlock(new BlockPos(5, 70, 5)).IsInGoal(5, 70, 5), "GoalGetToBlock accepts same block");

// GoalComposite picks the closest heuristic.
var gc = new GoalComposite(new GoalBlock(0, 64, 0), new GoalBlock(100, 64, 0));
Check(gc.IsInGoal(100, 64, 0), "GoalComposite accepts member goal");
Check(gc.Heuristic(99, 64, 0) < gc.Heuristic(10, 64, 0), "GoalComposite min heuristic");

// GoalInverted and GoalRunAway.
Check(!new GoalInverted(gb).IsInGoal(0, 64, 0), "GoalInverted never in goal");
var gra = new GoalRunAway(8, new BlockPos(0, 64, 0));
Check(gra.IsInGoal(9, 64, 0), "GoalRunAway far enough");
Check(!gra.IsInGoal(1, 64, 0), "GoalRunAway too close");

// BetterBlockPos hash matches Baritone longHash.
Check(BetterBlockPos.LongHash(1, 2, 3) == unchecked(((3457689L * 3241 + 1) * 8734625L + 2) * 2873465L + 3),
    "BetterBlockPos.LongHash formula");

Console.WriteLine("Baritone port base: OK");

// PathNode + BinaryHeapOpenSet: same 1-indexed decrease-key heap semantics.
var goal = new GoalBlock(0, 64, 0);
PathNode MakeNode(int x, double cost)
{
    var n = new PathNode(x, 64, 0, goal) { cost = cost, combinedCost = cost + goal.Heuristic(x, 64, 0) };
    return n;
}
var heap = new BinaryHeapOpenSet();
var a = MakeNode(10, 10);
var b = MakeNode(1, 1);
var c = MakeNode(5, 5);
heap.Insert(a);
heap.Insert(b);
heap.Insert(c);
Check(heap.Size() == 3, "BinaryHeapOpenSet.Size");
Check(ReferenceEquals(heap.RemoveLowest(), b), "BinaryHeapOpenSet removes lowest combinedCost");
// decrease-key on c
c.cost = 0;
c.combinedCost = 0 + goal.Heuristic(c.x, c.y, c.z);
heap.Update(c);
Check(ReferenceEquals(heap.RemoveLowest(), c), "BinaryHeapOpenSet decrease-key update");
Check(ReferenceEquals(heap.RemoveLowest(), a), "BinaryHeapOpenSet remaining order");
Check(heap.IsEmpty(), "BinaryHeapOpenSet.IsEmpty");

Console.WriteLine("Baritone port heap: OK");

// BlockState / CalculationContext / MovementHelper foundation.
var testWorld = new TestWorld();
var obsidian = BlockState.Make("Obsidian", solid: true);
var portal = BlockState.Make("NetherPortal", solid: false, fullBlock: false, pathfindable: true);
portal.IsPortal = true;
testWorld.Set(2, 64, 2, obsidian);
testWorld.Set(3, 65, 2, portal);
var calc = new CalculationContext(testWorld, allowBreak: false);
Check(MovementHelper.CanWalkOn(calc, 2, 64, 2), "MovementHelper.CanWalkOn obsidian");
Check(!MovementHelper.CanWalkOn(calc, 3, 65, 2), "MovementHelper.CanWalkOn rejects portal");
Check(MovementHelper.CanWalkThrough(calc, 3, 65, 2), "MovementHelper.CanWalkThrough portal");
Check(!MovementHelper.CanWalkThrough(calc, 2, 64, 2), "MovementHelper.CanWalkThrough rejects solid");
Check(calc.CostOfPlacingAt(3, 65, 2, portal) >= ActionCosts.COST_INF, "noThrowaway place cost is INF");
Check(MovementHelper.GetMiningDurationTicks(calc, 2, 64, 2, false) >= ActionCosts.COST_INF,
    "allowBreak=false solid mining cost is INF");
Check(MovementHelper.GetMiningDurationTicks(calc, 3, 65, 2, false) == 0,
    "passable block mining cost is 0");
Console.WriteLine("Baritone port world/movement-helper: OK");

// Movement cost layer: flat traverse, descend to a lower floor, downward.
var mw = new TestWorld();
for (int x = 0; x < 10; x++)
for (int z = 0; z < 10; z++)
{
    mw.Set(x, 63, z, obsidian);
    mw.Set(x, 64, z, obsidian);
}
for (int x = 4; x < 10; x++)
for (int z = 0; z < 10; z++)
    mw.Set(x, 64, z, BlockState.MakeAir()); // lower floor at y=63
// A one-block drop pit for MovementDownward (floor at y=62).
mw.Set(8, 62, 8, obsidian);
mw.Set(8, 63, 8, BlockState.MakeAir());
mw.Set(8, 64, 8, BlockState.MakeAir());
var mcalc = new CalculationContext(mw, allowBreak: false);
double traverse = MovementTraverse.Cost(mcalc, 1, 65, 1, 2, 1);
Check(traverse > 0 && traverse < ActionCosts.COST_INF, "MovementTraverse flat cost finite");
var descendRes = new MutableMoveResult();
MovementDescend.Cost(mcalc, 3, 65, 1, 4, 1, descendRes);
Check(descendRes.y == 64 && descendRes.cost < ActionCosts.COST_INF, "MovementDescend cost reaches lower floor");
Check(MovementDownward.Cost(mcalc, 8, 64, 8) < ActionCosts.COST_INF, "MovementDownward cost finite");
Check(MoveDefs.Offset(Moves.TRAVERSE_EAST).x == 1, "MoveDefs traverse east offset");
Check(MoveDefs.Offset(Moves.PARKOUR_NORTH).z == -4 && MoveDefs.Offset(Moves.PARKOUR_NORTH).dynamicXZ,
    "MoveDefs parkour offset");
Console.WriteLine("Baritone port movement cost: OK");

// A* core on a flat obsidian platform.
var aw = new TestWorld();
for (int x = 0; x < 16; x++)
for (int z = 0; z < 16; z++)
    aw.Set(x, 64, z, obsidian);
var acalc = new CalculationContext(aw, allowBreak: false);
var finder = new AStarPathFinder(new BetterBlockPos(1, 65, 1), 1, 65, 1,
    new GoalBlock(5, 65, 1), new Favoring(null, acalc), acalc);
var result = finder.Calculate(500, 2000);
Check(result.GetResultType() == PathCalculationResult.Type.SUCCESS_TO_GOAL, "A* finds flat goal");
var apath = result.GetPath();
Check(apath is not null, "A* returns a path");
if (apath is not null)
{
    Check(apath.GetSrc().Equals(new BetterBlockPos(1, 65, 1)), "A* path starts at start");
    Check(apath.GetDest().Equals(new BetterBlockPos(5, 65, 1)), "A* path ends at goal");
    Check(apath.Length() == 5, $"A* path length 5 (got {apath.Length()})");
    Check(apath.Movements().TrueForAll(m => m.GetCost() > 0 && m.GetCost() < ActionCosts.COST_INF),
        "A* path movements have finite positive costs");
}
Console.WriteLine("Baritone port A*: OK");
