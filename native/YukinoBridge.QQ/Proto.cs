using System.Buffers.Binary;
using System.Text;

namespace YukinoBridge.QQ;

// Only the protobuf wire format is implemented here, not reflection over SDK internals.
internal sealed class Proto
{
    private readonly MemoryStream buffer = new();
    public Proto UInt(int field, ulong value)
    {
        Tag(field, 0); Varint(value); return this;
    }
    public Proto Bytes(int field, ReadOnlySpan<byte> value)
    {
        Tag(field, 2); Varint(checked((ulong)value.Length)); buffer.Write(value); return this;
    }
    public Proto Text(int field, string value) => Bytes(field, Encoding.UTF8.GetBytes(value));
    public Proto Nested(int field, Proto value) => Bytes(field, value.Build());
    public byte[] Build() => buffer.ToArray();
    private void Tag(int field, int wire)
    {
        if (field is < 1 or > 536870911) throw new ArgumentOutOfRangeException(nameof(field));
        Varint(((ulong)field << 3) | (uint)wire);
    }
    private void Varint(ulong value)
    {
        while (value >= 128) { buffer.WriteByte((byte)((value & 127) | 128)); value >>= 7; }
        buffer.WriteByte((byte)value);
    }

    internal sealed record Field(int Number, int Wire, ulong Integer, byte[] Data);
    public static List<Field> Parse(ReadOnlySpan<byte> data)
    {
        if (data.Length > 2 * 1024 * 1024) throw Invalid();
        var fields = new List<Field>();
        int position = 0;
        while (position < data.Length)
        {
            ulong tag = Read(data, ref position);
            if ((tag >> 3) is 0 or > 536870911 || fields.Count >= 8192) throw Invalid();
            int number = (int)(tag >> 3), wire = (int)(tag & 7);
            ulong integer = 0; byte[] bytes = [];
            switch (wire)
            {
                case 0: integer = Read(data, ref position); break;
                case 1:
                    if (position + 8 > data.Length) throw Invalid();
                    integer = BinaryPrimitives.ReadUInt64LittleEndian(data[position..]); position += 8; break;
                case 2:
                    ulong length = Read(data, ref position);
                    if (length > (ulong)(data.Length - position)) throw Invalid();
                    bytes = data.Slice(position, (int)length).ToArray(); position += (int)length; break;
                case 5:
                    if (position + 4 > data.Length) throw Invalid();
                    integer = BinaryPrimitives.ReadUInt32LittleEndian(data[position..]); position += 4; break;
                default: throw Invalid();
            }
            fields.Add(new Field(number, wire, integer, bytes));
        }
        return fields;
    }
    public static ulong UInt(List<Field> fields, int number, ulong fallback = 0) => fields.LastOrDefault(field => field.Number == number && field.Wire == 0)?.Integer ?? fallback;
    public static byte[] Bytes(List<Field> fields, int number) => fields.LastOrDefault(field => field.Number == number && field.Wire == 2)?.Data ?? [];
    private static ulong Read(ReadOnlySpan<byte> data, ref int position)
    {
        ulong value = 0;
        for (int i = 0; i < 10; i++)
        {
            if (position == data.Length) throw Invalid();
            byte next = data[position++];
            if (i == 9 && next > 1) throw Invalid();
            value |= (ulong)(next & 127) << (7 * i);
            if ((next & 128) == 0) return value;
        }
        throw Invalid();
    }
    private static BridgeException Invalid() => new(1502, "Invalid QQ protobuf response");
}
