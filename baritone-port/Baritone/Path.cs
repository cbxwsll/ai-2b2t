using System;
using System.Collections.Generic;
using Baritone.Goals;

namespace Baritone.Pathing
{
    /// <summary>
    /// Port of baritone.pathing.calc.Path (node based IPath implementation).
    /// Source: src/main/java/baritone/pathing/calc/Path.java
    /// </summary>
    public sealed class Path : PathBase
    {
        private readonly BetterBlockPos start;
        private readonly BetterBlockPos end;
        private readonly List<BetterBlockPos> path;
        private readonly List<Movement> movementsList;
        private readonly List<PathNode> nodes;
        private readonly Goal goal;
        private readonly int numNodes;
        private readonly CalculationContext context;
        private volatile bool verified;

        public Path(BetterBlockPos realStart, PathNode start, PathNode end, int numNodes, Goal goal,
            CalculationContext context)
        {
            this.end = new BetterBlockPos(end.x, end.y, end.z);
            this.numNodes = numNodes;
            movementsList = new List<Movement>();
            this.goal = goal;
            this.context = context;

            PathNode? current = end;
            var tempPath = new List<BetterBlockPos>();
            var tempNodes = new List<PathNode>();
            while (current is not null)
            {
                tempNodes.Add(current);
                tempPath.Add(new BetterBlockPos(current.x, current.y, current.z));
                current = current.previous;
            }

            var startNodePos = new BetterBlockPos(start.x, start.y, start.z);
            if (!realStart.Equals(startNodePos) && start.Equals(end))
            {
                this.start = realStart;
                var fakeNode = new PathNode(realStart.x, realStart.y, realStart.z, goal) { cost = 0 };
                tempNodes.Add(fakeNode);
                tempPath.Add(realStart);
            }
            else
            {
                this.start = startNodePos;
            }

            tempPath.Reverse();
            tempNodes.Reverse();
            path = tempPath;
            nodes = tempNodes;
        }

        public override Goal GetGoal() => goal;

        private bool AssembleMovements()
        {
            if (path.Count == 0 || movementsList.Count != 0)
                throw new InvalidOperationException("Path must not be empty");
            for (int i = 0; i < path.Count - 1; i++)
            {
                double cost = nodes[i + 1].cost - nodes[i].cost;
                Movement? move = RunBackwards(path[i], path[i + 1], cost);
                if (move is null)
                    return true;
                movementsList.Add(move);
            }
            return false;
        }

        private Movement? RunBackwards(BetterBlockPos src, BetterBlockPos dest, double cost)
        {
            foreach (Moves moves in MoveDefs.All)
            {
                Movement move = MoveDefs.Apply0(context, moves, src);
                if (move.GetDest().Equals(dest))
                {
                    move.Override(Math.Min(move.CalculateCost(context), cost));
                    return move;
                }
            }
            return null;
        }

        public IPath PostProcess()
        {
            if (verified)
                throw new InvalidOperationException("Path must not be verified twice");
            verified = true;
            bool failed = AssembleMovements();
            foreach (Movement m in movementsList)
                m.CheckLoadedChunk(context);

            if (failed)
            {
                var res = new CutoffPath(this, Movements().Count);
                if (res.Movements().Count != movementsList.Count)
                    throw new InvalidOperationException("Path has wrong size after cutoff");
                return res;
            }
            ((IPath)this).SanityCheck();
            return this;
        }

        public override List<IMovement> Movements()
        {
            if (!verified)
                throw new InvalidOperationException("Path not yet verified");
            return movementsList.ConvertAll(m => (IMovement)m);
        }

        public override List<BetterBlockPos> Positions() => path;
        public override int GetNumNodesConsidered() => numNodes;
        public BetterBlockPos GetSrc() => start;
        public BetterBlockPos GetDest() => end;
    }
}
