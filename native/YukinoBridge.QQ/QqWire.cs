using Lagrange.Core;
using Lagrange.Core.Common.Entity;
using Lagrange.Core.Common.Interface;

namespace YukinoBridge.QQ;

internal sealed class QqWire(BotContext context)
{
    // Protocol layouts: Lagrange.Core v1 e17fe356 and V2 fe789c4a. See docs/native-qq.md.
    internal static Proto SetAdmin(long group, string uid, bool enable) => new Proto().UInt(1, checked((ulong)group)).Text(2, uid).UInt(3, enable ? 1u : 0u);
    internal static Proto Like(string uid, uint count) => new Proto().Text(11, uid).UInt(12, 71).UInt(13, count);
    internal static Proto ApproveFriend(string uid, bool approve) => new Proto().UInt(1, approve ? 3u : 5u).Text(2, uid);
    internal static Proto MoveFile(long group, string id, string parent, string target) => new Proto().Nested(6,
        new Proto().UInt(1, checked((ulong)group)).UInt(2, 7).UInt(3, 102).Text(4, id).Text(5, parent).Text(6, target));
    internal static Proto RenameFile(long group, string id, string parent, string name) => new Proto().Nested(5,
        new Proto().UInt(1, checked((ulong)group)).UInt(2, 7).UInt(3, 102).Text(4, id).Text(5, parent).Text(6, name));

    public async Task<List<Proto.Field>> Oidb(uint command, uint service, Proto body, uint reserved = 0, uint? transportService = null)
    {
        var envelope = new Proto().UInt(1, command).UInt(2, service).Nested(4, body).UInt(12, reserved);
        var response = await context.SendPacket(new BotSsoPacket($"OidbSvcTrpcTcp.0x{command:x}_{transportService ?? service}", envelope.Build()));
        if (response.RetCode != 0) throw new BridgeException(1502, $"QQ SSO rejected operation ({response.RetCode})");
        var fields = Proto.Parse(response.Data.Span);
        if (Proto.UInt(fields, 1) != command || Proto.UInt(fields, 2) != service) throw new BridgeException(1502, "QQ returned a mismatched OIDB response");
        ulong code = Proto.UInt(fields, 3);
        if (code != 0) throw new BridgeException(1502, $"QQ OIDB rejected operation ({code})");
        return Proto.Parse(Proto.Bytes(fields, 4));
    }

    internal static List<Proto.Field> Result(List<Proto.Field> fields, int nestedField)
    {
        byte[] body = Proto.Bytes(fields, nestedField);
        if (body.Length == 0) throw new BridgeException(1502, "QQ operation response is missing its result");
        var result = Proto.Parse(body);
        ulong code = Proto.UInt(result, 1);
        if (code != 0) throw new BridgeException(1502, $"QQ file operation rejected ({code})");
        return result;
    }
}
