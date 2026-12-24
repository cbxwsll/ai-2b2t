using System;
using System.Collections.Generic;
using System.Diagnostics;
using Baritone.Goals;

namespace Baritone.Pathing
{
    /// <summary>
    /// Port of baritone.pathing.calc.AbstractNodeCostSearch.
    /// Source: src/main/java/baritone/pathing/calc/AbstractNodeCostSearch.java
    /// </summary>
    public abstract class AbstractNodeCostSearch : IPathFinder
    {
        protected readonly BetterBlockPos realStart;
        protected readonly int startX;
        protected readonly int startY;
        protected readonly int startZ;
        protected readonly Goal goal;
        private readonly CalculationContext context;
        private readonly Dictionary<long, PathNode> map = new();
        protected PathNode? startNode;
        protected PathNode? mostRecentConsidered;
        protected readonly PathNode?[] bestSoFar = new PathNode?[COEFFICIENTS.Length];
        private volatile bool isFinished;
        protected bool cancelRequested;
        public int NodesExpanded { get; protected set; }
        public PathNode? MostRecentNode => mostRecentConsidered;

        protected static readonly double[] COEFFICIENTS = { 1.5, 2, 2.5, 3, 4, 5, 10 };
        protected const double MIN_DIST_PATH = 5;
        protected const double MIN_IMPROVEMENT = 0.01;

        protected AbstractNodeCostSearch(BetterBlockPos realStart, int startX, int startY, int startZ, Goal goal,
            CalculationContext context)
        {
            this.realStart = realStart;
            this.startX = startX;
            this.startY = startY;
            this.startZ = startZ;
            this.goal = goal;
            this.context = context;
        }

        public void Cancel() => cancelRequested = true;

        public PathCalculationResult Calculate(long primaryTimeout, long failureTimeout)
        {
            if (isFinished)
                throw new InvalidOperationException("Path finder cannot be reused!");
            cancelRequested = false;
            try
            {
                IPath? path = Calculate0(primaryTimeout, failureTimeout);
                if (cancelRequested)
                    return new PathCalculationResult(PathCalculationResult.Type.CANCELLATION);
                if (path is null)
                    return new PathCalculationResult(PathCalculationResult.Type.FAILURE);
                path = path is Path concretePath ? concretePath.PostProcess() : path.PostProcess();
                path = path.CutoffAtLoadedChunks(context.Bsi);
                path = path.StaticCutoff(goal);
                return goal.IsInGoal(path.GetDest())
                    ? new PathCalculationResult(PathCalculationResult.Type.SUCCESS_TO_GOAL, path)
                    : new PathCalculationResult(PathCalculationResult.Type.SUCCESS_SEGMENT, path);
            }
            catch (Exception)
            {
                return new PathCalculationResult(PathCalculationResult.Type.EXCEPTION);
            }
            finally
            {
                isFinished = true;
            }
        }

        protected abstract IPath? Calculate0(long primaryTimeout, long failureTimeout);

        protected double GetDistFromStartSq(PathNode n)
        {
            int xDiff = n.x - startX;
            int yDiff = n.y - startY;
            int zDiff = n.z - startZ;
            return xDiff * xDiff + yDiff * yDiff + zDiff * zDiff;
        }

        protected PathNode GetNodeAtPosition(int x, int y, int z, long hashCode)
        {
            if (!map.TryGetValue(hashCode, out PathNode? node) || node is null)
            {
                node = new PathNode(x, y, z, goal);
                map[hashCode] = node;
            }
            return node;
        }

        public IPath? PathToMostRecentNodeConsidered()
        {
            if (mostRecentConsidered is null || startNode is null)
                return null;
            return new Path(realStart, startNode, mostRecentConsidered, 0, goal, context);
        }

        public IPath? BestPathSoFar() => BestSoFar(false, 0);

        protected IPath? BestSoFar(bool logInfo, int numNodes)
        {
            if (startNode is null)
                return null;
            double bestDist = 0;
            for (int i = 0; i < COEFFICIENTS.Length; i++)
            {
                if (bestSoFar[i] is null)
                    continue;
                double dist = GetDistFromStartSq(bestSoFar[i]!);
                if (dist > bestDist)
                    bestDist = dist;
                if (dist > MIN_DIST_PATH * MIN_DIST_PATH)
                    return new Path(realStart, startNode, bestSoFar[i]!, numNodes, goal, context);
            }
            return null;
        }

        public bool IsFinished() => isFinished;
        public Goal GetGoal() => goal;
        public BetterBlockPos GetStart() => new(startX, startY, startZ);
        protected int MapSize() => map.Count;
    }

    /// <summary>
    /// Port of baritone.pathing.calc.AStarPathFinder. This is the original
    /// coefficient-based A* loop, node map, open heap and best-so-far logic.
    /// </summary>
    public sealed class AStarPathFinder : AbstractNodeCostSearch
    {
        private readonly Favoring favoring;
        private readonly CalculationContext calcContext;

        public AStarPathFinder(BetterBlockPos realStart, int startX, int startY, int startZ, Goal goal,
            Favoring favoring, CalculationContext context)
            : base(realStart, startX, startY, startZ, goal, context)
        {
            this.favoring = favoring;
            calcContext = context;
        }

        protected override IPath? Calculate0(long primaryTimeout, long failureTimeout)
        {
            int minY = calcContext.World.MinY;
            int height = calcContext.World.Height;
            startNode = GetNodeAtPosition(startX, startY, startZ, BetterBlockPos.LongHash(startX, startY, startZ));
            startNode.cost = 0;
            startNode.combinedCost = startNode.estimatedCostToGoal;
            var openSet = new BinaryHeapOpenSet();
            openSet.Insert(startNode);
            double[] bestHeuristicSoFar = new double[COEFFICIENTS.Length];
            for (int i = 0; i < bestHeuristicSoFar.Length; i++)
            {
                bestHeuristicSoFar[i] = startNode.estimatedCostToGoal;
                bestSoFar[i] = startNode;
            }
            var res = new MutableMoveResult();
            BetterWorldBorder worldBorder = calcContext.WorldBorder;
            var sw = Stopwatch.StartNew();
            long primaryTimeoutTime = primaryTimeout;
            long failureTimeoutTime = failureTimeout;
            bool failing = true;
            int numNodes = 0;
            int numMovementsConsidered = 0;
            int numEmptyChunk = 0;
            bool isFavoring = !favoring.IsEmpty();
            int timeCheckInterval = 1 << 6;
            int pathingMaxChunkBorderFetch = BaritoneSettings.PathingMaxChunkBorderFetch;
            double minimumImprovement = BaritoneSettings.MinimumImprovementRepropagation ? MIN_IMPROVEMENT : 0;
            Moves[] allMoves = MoveDefs.All;

            while (openSet.Size() > 0 && numEmptyChunk < pathingMaxChunkBorderFetch && !cancelRequested)
            {
                if ((numNodes & (timeCheckInterval - 1)) == 0)
                {
                    long now = sw.ElapsedMilliseconds;
                    if (now >= failureTimeoutTime || (!failing && now >= primaryTimeoutTime))
                        break;
                }
                PathNode currentNode = openSet.RemoveLowest();
                mostRecentConsidered = currentNode;
                numNodes++;
                NodesExpanded = numNodes;
                if (goal.IsInGoal(currentNode.x, currentNode.y, currentNode.z))
                    return new Path(realStart, startNode, currentNode, numNodes, goal, calcContext);

                foreach (Moves move in allMoves)
                {
                    var (mx, my, mz, dynamicXZ, dynamicY) = MoveDefs.Offset(move);
                    int newX = currentNode.x + mx;
                    int newZ = currentNode.z + mz;
                    if ((newX >> 4 != currentNode.x >> 4 || newZ >> 4 != currentNode.z >> 4)
                        && !calcContext.IsLoaded(newX, newZ))
                    {
                        if (!dynamicXZ)
                            numEmptyChunk++;
                        continue;
                    }
                    if (!dynamicXZ && !worldBorder.EntirelyContains(newX, newZ))
                        continue;
                    if (currentNode.y + my > height || currentNode.y + my < minY)
                        continue;
                    res.Reset();
                    MoveDefs.Apply(calcContext, move, currentNode.x, currentNode.y, currentNode.z, res);
                    numMovementsConsidered++;
                    double actionCost = res.cost;
                    if (actionCost >= ActionCosts.COST_INF)
                        continue;
                    if (actionCost <= 0 || double.IsNaN(actionCost))
                        throw new InvalidOperationException($"{move} calculated implausible cost {actionCost}");
                    if (dynamicXZ && !worldBorder.EntirelyContains(res.x, res.z))
                        continue;
                    if (!dynamicXZ && (res.x != newX || res.z != newZ))
                        throw new InvalidOperationException($"{move} ended at unexpected x/z");
                    if (!dynamicY && res.y != currentNode.y + my)
                        throw new InvalidOperationException($"{move} ended at unexpected y");

                    long hashCode = BetterBlockPos.LongHash(res.x, res.y, res.z);
                    if (isFavoring)
                        actionCost *= favoring.Calculate(hashCode);
                    PathNode neighbor = GetNodeAtPosition(res.x, res.y, res.z, hashCode);
                    double tentativeCost = currentNode.cost + actionCost;
                    if (neighbor.cost - tentativeCost > minimumImprovement)
                    {
                        neighbor.previous = currentNode;
                        neighbor.cost = tentativeCost;
                        neighbor.combinedCost = tentativeCost + neighbor.estimatedCostToGoal;
                        if (neighbor.IsOpen())
                            openSet.Update(neighbor);
                        else
                            openSet.Insert(neighbor);
                        for (int i = 0; i < COEFFICIENTS.Length; i++)
                        {
                            double heuristic = neighbor.estimatedCostToGoal + neighbor.cost / COEFFICIENTS[i];
                            if (bestHeuristicSoFar[i] - heuristic > minimumImprovement)
                            {
                                bestHeuristicSoFar[i] = heuristic;
                                bestSoFar[i] = neighbor;
                                if (failing && GetDistFromStartSq(neighbor) > MIN_DIST_PATH * MIN_DIST_PATH)
                                    failing = false;
                            }
                        }
                    }
                }
            }
            if (cancelRequested)
                return null;
            return BestSoFar(true, numNodes);
        }
    }
}
