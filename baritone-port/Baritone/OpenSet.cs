using System;

namespace Baritone.Pathing
{
    /// <summary>
    /// Port of baritone.pathing.calc.openset.IOpenSet.
    /// </summary>
    public interface IOpenSet
    {
        void Insert(PathNode value);
        void Update(PathNode val);
        bool IsEmpty();
        PathNode RemoveLowest();
        int Size();
    }

    /// <summary>
    /// Port of baritone.pathing.calc.openset.BinaryHeapOpenSet.
    /// Source: src/main/java/baritone/pathing/calc/openset/BinaryHeapOpenSet.java
    /// The heap is 1-indexed, exactly like the original.
    /// </summary>
    public sealed class BinaryHeapOpenSet : IOpenSet
    {
        private const int INITIAL_CAPACITY = 1024;
        private PathNode?[] array;
        private int size;

        public BinaryHeapOpenSet() : this(INITIAL_CAPACITY) { }

        public BinaryHeapOpenSet(int size)
        {
            this.size = 0;
            array = new PathNode[size];
        }

        public int Size() => size;

        public void Insert(PathNode value)
        {
            if (size >= array.Length - 1)
                Array.Resize(ref array, array.Length << 1);
            size++;
            value.heapPosition = size;
            array[size] = value;
            Update(value);
        }

        public void Update(PathNode val)
        {
            int index = val.heapPosition;
            int parentInd = index >> 1;
            double cost = val.combinedCost;
            PathNode? parentNode = array[parentInd];
            while (index > 1 && parentNode is not null && parentNode.combinedCost > cost)
            {
                array[index] = parentNode;
                array[parentInd] = val;
                val.heapPosition = parentInd;
                parentNode.heapPosition = index;
                index = parentInd;
                parentInd = index >> 1;
                parentNode = array[parentInd];
            }
        }

        public bool IsEmpty() => size == 0;

        public PathNode RemoveLowest()
        {
            if (size == 0)
                throw new InvalidOperationException("Cannot remove from empty heap");
            PathNode result = array[1]!;
            PathNode val = array[size]!;
            array[1] = val;
            val.heapPosition = 1;
            array[size] = null;
            size--;
            result.heapPosition = -1;
            if (size < 2)
                return result;
            int index = 1;
            int smallerChild = 2;
            double cost = val.combinedCost;
            do
            {
                PathNode smallerChildNode = array[smallerChild]!;
                double smallerChildCost = smallerChildNode.combinedCost;
                if (smallerChild < size)
                {
                    PathNode rightChildNode = array[smallerChild + 1]!;
                    double rightChildCost = rightChildNode.combinedCost;
                    if (smallerChildCost > rightChildCost)
                    {
                        smallerChild++;
                        smallerChildCost = rightChildCost;
                        smallerChildNode = rightChildNode;
                    }
                }
                if (cost <= smallerChildCost)
                    break;
                array[index] = smallerChildNode;
                array[smallerChild] = val;
                val.heapPosition = smallerChild;
                smallerChildNode.heapPosition = index;
                index = smallerChild;
            } while ((smallerChild <<= 1) <= size);
            return result;
        }
    }
}
