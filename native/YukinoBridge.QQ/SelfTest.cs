using System.Security.Cryptography;
using System.Text.Json.Nodes;
using Lagrange.Core.Common;
using Lagrange.Core.Events.EventArgs;
using Lagrange.Core.Message;

namespace YukinoBridge.QQ;

internal static partial class SelfTest
{
    internal static void Run()
    {
        TestLoginDiagnostics();
        TestSigning();
        string directory = Path.Combine(Path.GetTempPath(), "yukinobridge-qq-test-" + Guid.NewGuid().ToString("N"));
        string keyVariable = "YUKINOBRIDGE_QQ_SELF_TEST_KEY";
        string key = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32));
        Environment.SetEnvironmentVariable(keyVariable, key);
        Directory.CreateDirectory(directory);
        try
        {
            using (var vault = new SessionVault(directory, keyVariable, 12345))
            {
                var session = BotKeystore.CreateEmpty(); session.Uin = 12345; session.Uid = "not-plaintext-session-data";
                vault.Save(session).GetAwaiter().GetResult();
                Assert(vault.Load().Uid == session.Uid, "session roundtrip");
                Assert(!File.ReadAllText(Path.Combine(directory, "session.enc")).Contains(session.Uid), "session encryption");
                Throws(() => new SessionVault(directory, keyVariable, 12345), "account lease");
                byte[] bytes = File.ReadAllBytes(Path.Combine(directory, "session.enc")); bytes[^1] ^= 1;
                File.WriteAllBytes(Path.Combine(directory, "session.enc"), bytes);
                Throws(() => vault.Load(), "session authentication");
            }
            File.Delete(Path.Combine(directory, "session.enc"));
            int first;
            using (var index = new MessageIndex(directory))
            {
                first = index.Remember(50, true, ulong.MaxValue, 100, 200);
                Assert(first == index.Remember(50, true, ulong.MaxValue), "stable ids");
                Assert(index.Find(first).Sequence == ulong.MaxValue, "lossless QQ sequence");
                Assert(index.Remember(51, true, ulong.MaxValue) != first, "conversation isolation");
                Assert(index.Remember(50, false, ulong.MaxValue) != first, "private/group isolation");
                Assert(index.Remember(50, false, 1, 100) != index.Remember(50, false, 1, 200), "private sender sequence isolation");
                string flag = index.RememberFriendRequest(100, "u_test");
                Assert(index.FriendRequest(flag) == "u_test", "persisted friend request");
                index.CompleteFriendRequest(flag);
                Throws(() => index.FriendRequest(flag), "friend request cannot be handled twice");
                string renewedFlag = index.RememberFriendRequest(100, "u_test");
                Assert(renewedFlag != flag, "new friend request rotates its flag");
                Throws(() => index.FriendRequest(flag), "new request does not reactivate an old flag");
                 Assert(index.FriendRequest(renewedFlag) == "u_test", "new friend request remains actionable");
                 index.RememberImage("known-image", first, "https://example.invalid/observed");
                 Assert(index.FindImage("known-image").MessageId == first, "registered image index");
                 Throws(() => index.FindImage("https://example.invalid/arbitrary"), "get_image rejects arbitrary identifiers");
                 index.RememberForward("private-forward", 51, false);
                 Assert(index.FindForward("private-forward") == (51L, false), "private forward context");
                using var media = new MediaSource([directory], 1024);
                var codec = new MessageCodec(index, media, 12345, _ => throw new InvalidOperationException());
                var chain = new MessageBuilder().Text("[CQ:at,qq=all] & hello").Build();
                var evt = codec.Decode(BotMessage.CreateCustomGroup(50, 100, "Alice", 200, chain));
                Assert(evt["group_id"]!.GetValue<long>() == 50, "group event");
                 Assert(evt["raw_message"]!.GetValue<string>().StartsWith("&#91;CQ:"), "CQ escaping");
                 var privateEvent = codec.Decode(BotMessage.CreateCustomFriend(12345, "Bot", 51, "Peer", 200, chain));
                 Assert(privateEvent["target_id"]!.GetValue<long>() == 51 && privateEvent["peer_id"]!.GetValue<long>() == 51, "private get_msg conversation proof");
                var resources = new List<IDisposable>();
                var encoded = codec.Encode(JsonNode.Parse("[{\"type\":\"text\",\"data\":{\"text\":\"hello\"}}]"), 50, true, resources).GetAwaiter().GetResult();
                Assert(encoded.Count == 1, "outgoing text");
                Throws(() => codec.Encode(JsonNode.Parse("[{\"type\":\"unsupported\",\"data\":{}}]"), 50, true, resources).GetAwaiter().GetResult(), "unsupported segments fail");
                File.WriteAllText(Path.Combine(directory, "allowed.txt"), "media");
                using var local = media.Read(Path.Combine(directory, "allowed.txt")).GetAwaiter().GetResult();
                Assert(local.Length == 5, "local media");
                Throws(() => media.Read(Path.Combine(directory, "..", "outside.txt")).GetAwaiter().GetResult(), "media root confinement");
                using var base64 = media.Read("base64://aGVsbG8=").GetAwaiter().GetResult();
                Assert(base64.Length == 5, "base64 media");
                 Throws(() => media.Read("base64://" + Convert.ToBase64String(new byte[2048])).GetAwaiter().GetResult(), "media limit");
                 Throws(() => media.Read(Path.Combine(directory, "missing.txt")).GetAwaiter().GetResult(), "missing attachment fails before submission");
                 using var confined = new MediaSource([directory], 1024, []);
                 Throws(() => confined.Read("https://example.invalid/not-allowed").GetAwaiter().GetResult(), "media origin allowlist");
                 using var budgeted = new MediaSource([directory], 1024, null, 5);
                 var held = new List<IDisposable>();
                 budgeted.Track(new MemoryStream(new byte[3]), held);
                 Throws(() => budgeted.Track(new MemoryStream(new byte[3]), held), "aggregate media budget");
                 foreach (var resource in held) resource.Dispose();
            }
            using (var reopened = new MessageIndex(directory))
            {
                Assert(reopened.Find(first).Peer == 50, "restart persistence");
                Assert(reopened.FindForward("private-forward") == (51L, false), "forward context survives restart");
            }
            Assert(QqBridge.ParseGroupFlag("sbq1:12345:50:7:1:0", 12345).Group == 50, "group request flag");
            Throws(() => QqBridge.ParseGroupFlag("sbq1:999:50:7:1:0", 12345), "wrong-account request flag");
            Assert(QqBridge.Actions.Length == QqBridge.Actions.Distinct().Count(), "unique capabilities");
            Assert(Convert.ToHexString(QqWire.SetAdmin(123, "u_test", true).Build()) == "087B1206755F746573741801", "admin wire fixture");
            Assert(Convert.ToHexString(QqWire.Like("u_test", 3).Build()) == "5A06755F7465737460476803", "like wire fixture");
            Assert(Convert.ToHexString(QqWire.ApproveFriend("u_test", true).Build()) == "08031206755F74657374", "approval wire fixture");
            Assert(Convert.ToHexString(QqWire.MoveFile(123, "file", "/", "/dest").Build()) == "3216087B10071866220466696C652A012F32052F64657374", "file move includes destination directory");
            var proto = Proto.Parse(new Proto().UInt(1, ulong.MaxValue).Text(2, "你好").Build());
            Assert(Proto.UInt(proto, 1) == ulong.MaxValue, "protobuf uint64");
            Assert(System.Text.Encoding.UTF8.GetString(Proto.Bytes(proto, 2)) == "你好", "protobuf UTF-8");
            Throws(() => Proto.Parse([0]), "protobuf invalid tag");
            Throws(() => Proto.Parse([0x12, 0x7f, 1]), "protobuf truncated bytes");
            Throws(() => Proto.Parse([0x08, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x02]), "protobuf integer overflow");
        }
        finally { Environment.SetEnvironmentVariable(keyVariable, null); Directory.Delete(directory, true); }
    }

    private static void TestLoginDiagnostics()
    {
        long time = 1000;
        var published = new List<JsonObject>();
        var diagnostics = new LoginDiagnostics(published.Add, () => time);
        Assert(diagnostics.Snapshot() is null, "no fabricated login attempt");
        diagnostics.Begin();
        string first = diagnostics.Snapshot()!.Text("attemptId");
        Assert(first.Length == 12 && diagnostics.Snapshot()!.Text("stage") == "connecting", "login attempt identity");
        time += 100; diagnostics.Record("qr_pending", "qr");
        Assert(diagnostics.QrStatus(BotQrCodeQueryEvent.TransEmpState.WaitingForScan) == "qr", "waiting for scan mapping");
        int count = published.Count;
        diagnostics.QrStatus(BotQrCodeQueryEvent.TransEmpState.WaitingForScan);
        Assert(published.Count == count, "repeated polling is coalesced");
        time += 100; Assert(diagnostics.QrStatus(BotQrCodeQueryEvent.TransEmpState.WaitingForConfirm) == "confirm", "waiting for confirmation mapping");
        time += 100; Assert(diagnostics.QrStatus(BotQrCodeQueryEvent.TransEmpState.Confirmed) == "connecting", "confirmed mapping");
        diagnostics.Record("login_rejected", "login", 123);
        time += 100; Assert(diagnostics.QrStatus(BotQrCodeQueryEvent.TransEmpState.CodeExpired) == "expired", "expired mapping");
        diagnostics.Record("sdk_error", "sdk", exceptionType: nameof(IOException));
        diagnostics.Record("unknown", "offline", 1); diagnostics.Finish(false);
        var snapshot = diagnostics.Snapshot()!;
        Assert(snapshot["lastFailure"]!.AsObject().Text("stage") == "login_rejected" && snapshot["lastFailure"]!["code"]!.GetValue<int>() == 123,
            "expiry, network errors and login completion preserve explicit rejection");
        Assert(snapshot.Number("elapsedMs") == 400, "elapsed login duration");
        count = published.Count;
        diagnostics.QrStatus(BotQrCodeQueryEvent.TransEmpState.WaitingForScan);
        Assert(published.Count == count, "late polling cannot reactivate login");
        snapshot["lastFailure"]!["code"] = 999;
        Assert(diagnostics.Snapshot()!["lastFailure"]!["code"]!.GetValue<int>() == 123, "diagnostic snapshot isolation");
        for (int i = 0; i < 100; i++) diagnostics.Record("unknown", "offline", i);
        snapshot = diagnostics.Snapshot()!;
        Assert(snapshot["events"]!.AsArray().Count == LoginDiagnostics.Capacity && snapshot.Flag("truncated"), "bounded login timeline");
        Assert(snapshot["lastFailure"]!.AsObject().Text("stage") == "login_rejected", "failure survives timeline eviction");
        time += LoginDiagnostics.RetentionMs;
        Assert(diagnostics.Snapshot() is null, "diagnostic retention");
        diagnostics.Begin();
        Assert(diagnostics.Snapshot()!.Text("attemptId") != first && diagnostics.Snapshot()!["lastFailure"] is null, "new login clears previous failure");
        diagnostics.QrStatus(BotQrCodeQueryEvent.TransEmpState.CodeExpired); diagnostics.Finish(false);
        snapshot = diagnostics.Snapshot()!;
        Assert(snapshot.Text("stage") == "timeout" && snapshot["lastFailure"]!.AsObject().Text("source") == "qr_query", "expiry is not a login rejection");
        diagnostics.Begin(); diagnostics.QrStatus(BotQrCodeQueryEvent.TransEmpState.Invalid); diagnostics.Finish(false);
        Assert(diagnostics.Snapshot()!.Text("stage") == "unknown", "unknown SDK status remains unknown");
        diagnostics.Begin(); diagnostics.Finish(false);
        Assert(diagnostics.Snapshot()!.Text("stage") == "unknown" && diagnostics.Snapshot()!["code"] is null, "missing SDK code remains null");
        diagnostics.Begin(); diagnostics.Cancel(); diagnostics.Finish(false);
        Assert(diagnostics.Snapshot()!.Text("stage") == "canceled", "manual cancellation has one outcome");
        diagnostics.Begin(); diagnostics.Record("online", "online"); diagnostics.Finish(true);
        Assert(diagnostics.Snapshot()!.Text("stage") == "online" && diagnostics.Snapshot()!["lastFailure"] is null, "successful login outcome");
    }

    private static void Assert(bool condition, string name) { if (!condition) throw new Exception("Self-test failed: " + name); }
    private static void Throws(Action action, string name)
    {
        try { action(); } catch (BridgeException) { return; }
        throw new Exception("Self-test expected failure: " + name);
    }
}
