using System;
using Baritone.Pathing;

namespace Baritone
{
    /// <summary>
    /// C# equivalent of the Minecraft BlockState data that Baritone's
    /// movement code reads. The values are filled from MCC's Block/Material/
    /// BlockShapes by the adapter; the pathfinder itself never touches MCC
    /// types, so the port stays independent from MCC's Movement.
    /// </summary>
    public sealed class BlockState
    {
        public string Name = "Air";
        public bool IsAir = true;
        public bool IsSolid;
        public bool IsLiquid;
        public bool IsWater;
        public bool IsLava;
        public bool IsReplaceable = true;
        public bool IsPathfindable = true;
        public bool IsClimbable;
        public bool IsDoor;
        public bool IsFenceGate;
        public bool IsSlab;
        public bool IsStairs;
        public bool IsCarpet;
        public bool IsSnow;
        public bool IsCobweb;
        public bool IsLadder;
        public bool IsVine;
        public bool IsSoulSand;
        public bool IsPortal;
        public bool IsFalling;
        public bool IsBottomSlab;
        public bool IsTopSlab;
        public bool IsDoubleSlab;
        public bool IsFullBlock;
        public bool CanHarmPlayers;
        public bool IsTransparent = true;
        public bool IsBlockNormalCube;
        public double Hardness;
        public double CollisionTop;

        public static BlockState MakeAir() => new();

        public static BlockState Make(string name, bool solid, bool fullBlock = true, bool pathfindable = false)
        {
            return new BlockState
            {
                Name = name,
                IsAir = false,
                IsSolid = solid,
                IsReplaceable = !solid,
                IsPathfindable = pathfindable,
                IsFullBlock = fullBlock,
                IsTransparent = !fullBlock,
                IsBlockNormalCube = fullBlock && solid,
                CollisionTop = fullBlock ? 1.0 : 0.0,
                Hardness = 50
            };
        }
    }

    /// <summary>
    /// Baritone's world view. The live adapter reads MCC's World; tests can
    /// use an in-memory implementation.
    /// </summary>
    public interface IWorldData
    {
        int MinY { get; }
        int Height { get; }
        BetterWorldBorder WorldBorder { get; }
        BlockState GetBlockState(int x, int y, int z);
        bool IsLoaded(int x, int z);
    }

    /// <summary>
    /// Port of baritone.utils.BlockStateInterface (world access subset).
    /// </summary>
    public sealed class BlockStateInterface
    {
        public readonly IWorldData World;
        public readonly bool ForUseOnAnotherThread;

        public BlockStateInterface(IWorldData world, bool forUseOnAnotherThread = false)
        {
            World = world;
            ForUseOnAnotherThread = forUseOnAnotherThread;
        }

        public BlockState Get0(int x, int y, int z) => World.GetBlockState(x, y, z);
        public BlockState Get(int x, int y, int z) => Get0(x, y, z);
        public bool IsLoaded(int x, int z) => World.IsLoaded(x, z);
        public bool WorldContainsLoadedChunk(int x, int z) => World.IsLoaded(x, z);
        public bool CanPlaceAt(int x, int z) => World.WorldBorder.CanPlaceAt(x, z);
    }
}
