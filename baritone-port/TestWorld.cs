using Baritone;
using Baritone.Pathing;

namespace BaritonePort
{
    /// <summary>In-memory IWorldData for tests and the synthetic path harness.</summary>
    public sealed class TestWorld : IWorldData
    {
        private readonly BlockState[,,] blocks = new BlockState[16, 384, 16];

        public int MinY => -64;
        public int Height => 384;
        public BetterWorldBorder WorldBorder { get; } = new();

        public TestWorld()
        {
            for (int x = 0; x < 16; x++)
            for (int y = 0; y < 384; y++)
            for (int z = 0; z < 16; z++)
                blocks[x, y, z] = BlockState.MakeAir();
        }

        public void Set(int x, int y, int z, BlockState state) => blocks[x, y, z] = state;

        public BlockState GetBlockState(int x, int y, int z) =>
            x is < 0 or >= 16 || z is < 0 or >= 16 || y < 0 || y >= 384
                ? BlockState.MakeAir()
                : blocks[x, y, z];

        public bool IsLoaded(int x, int z) => x is >= 0 and < 16 && z is >= 0 and < 16;
    }
}
