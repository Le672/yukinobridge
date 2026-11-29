using System.Text.Json.Nodes;
using Lagrange.Core.Common.Entity;
using Lagrange.Core.Message;
using Lagrange.Core.Message.Entities;

namespace YukinoBridge.QQ;

internal sealed class MessageCodec(MessageIndex index, MediaSource media, long selfId, Func<int, Task<BotMessage>> resolve)
{
    public async Task<MessageChain> Encode(JsonNode? value, long peer, bool group, List<IDisposable> resources, int depth = 0)
    {
        if (depth > 8) throw new BridgeException(1400, "Forward nesting exceeds eight levels");
        if (value is not JsonArray segments || segments.Count is 0 or > 200) throw new BridgeException(1400, "message must contain 1 to 200 message segments");
        var builder = new MessageBuilder();
        foreach (var node in segments)
        {
            var segment = node as JsonObject ?? throw new BridgeException(1400, "Invalid message segment");
            var data = segment["data"] as JsonObject ?? throw new BridgeException(1400, "Segment data must be an object");
            switch (segment.Text("type"))
            {
                case "text": builder.Text(data.Text("text")); break;
                case "at":
                    if (!group) throw new BridgeException(1400, "at requires a group message");
                    builder.Mention(data["qq"]?.ToString() == "all" ? 0 : data.Number("qq"), data["name"]?.ToString()); break;
                case "reply":
                    int messageId = checked((int)data.Number("id", max: int.MaxValue));
                    var reference = index.Find(messageId);
                    if (reference.Peer != peer || reference.Group != group) throw new BridgeException(1400, "Reply belongs to a different conversation");
                    builder.Reply(await resolve(messageId)); break;
                case "image":
                    var image = media.Track(await media.Read(data.Text("file")), resources);
                    builder.Image(image, data.Text("summary", "[图片]"), checked((int)data.Number("sub_type", 0, 0, 100)), false); break;
                case "record":
                    var record = media.Track(await media.Read(data.Text("file")), resources); builder.Record(record); break;
                case "video":
                    var video = media.Track(await media.Read(data.Text("file")), resources);
                    Stream? thumbnail = null;
                    if (data["thumb"] is not null) thumbnail = media.Track(await media.Read(data.Text("thumb")), resources);
                    builder.Video(video, thumbnail); break;
                case "json":
                    string json = data["data"] is JsonObject jsonObject ? jsonObject.ToJsonString() : data.Text("data");
                    try { if (JsonNode.Parse(json) is not JsonObject) throw new System.Text.Json.JsonException(); }
                    catch (System.Text.Json.JsonException) { throw new BridgeException(1400, "JSON card must contain a JSON object"); }
                    builder += new LightAppEntity(json); break;
                case "forward": builder.MultiMsg(data.Text("id")); break;
                case "node":
                    var messages = new List<BotMessage>();
                    if (data["id"] is not null) messages.Add(await resolve(checked((int)data.Number("id", max: int.MaxValue))));
                    else
                    {
                        long sender = data.Number(data["user_id"] is null ? "uin" : "user_id");
                        string name = data.Text(data["nickname"] is null ? "name" : "nickname");
                        long time = data.Number("time", DateTimeOffset.UtcNow.ToUnixTimeSeconds(), 0);
                        var chain = await Encode(data["content"], peer, group, resources, depth + 1);
                        messages.Add(group ? BotMessage.CreateCustomGroup(peer, sender, name, time, chain)
                            : BotMessage.CreateCustomFriend(sender, name, peer, "", time, chain));
                    }
                    builder.MultiMsg(messages); break;
                default: throw new BridgeException(1404, $"Native QQ driver does not implement outgoing segment: {segment.Text("type")}");
            }
        }
        return builder.Build();
    }

    public JsonObject Decode(BotMessage message, int depth = 0)
    {
        int id = index.Remember(message, selfId);
        bool group = message.Contact is BotGroupMember;
        long peer = message.Contact is BotGroupMember member ? member.Group.GroupUin
            : message.Contact.Uin == selfId ? message.Receiver.Uin : message.Contact.Uin;
        var segments = new JsonArray();
         foreach (var entity in message.Entities)
         {
             if (entity is ImageEntity observed) index.RememberImage(observed.FileUuid, id, observed.FileUrl);
             if (entity is MultiMsgEntity observedForward) index.RememberForward(observedForward.ResId, peer, group);
            JsonObject segment = entity switch
            {
                TextEntity text => Segment("text", new { text = text.Text }),
                MentionEntity at => Segment("at", new { qq = at.Uin == 0 ? "all" : at.Uin.ToString() }),
                FaceEntity face => Segment("face", new { id = face.FaceId.ToString(), large = face.IsLarge }),
                ImageEntity image => Segment("image", new { file = image.FileUuid, url = image.FileUrl, summary = image.Summary, sub_type = image.SubType }),
                RecordEntity record => Segment("record", new { file = record.FileUuid, url = record.FileUrl, length = record.RecordLength }),
                VideoEntity video => Segment("video", new { file = video.FileUuid, url = video.FileUrl }),
                LightAppEntity card => Segment("json", new { data = card.Payload }),
                ReplyEntity reply => Segment("reply", new { id = index.Remember(peer, group, reply.SrcSequence, reply.Source?.Uin ?? 0).ToString() }),
                MultiMsgEntity forward => Segment("forward", new { id = forward.ResId }),
                _ => Segment("qq.unsupported", new { entity = entity.GetType().Name }),
            };
            segments.Add(segment);
        }
        var sender = new JsonObject { ["user_id"] = message.Contact.Uin, ["nickname"] = message.Contact.Nickname };
        if (message.Contact is BotGroupMember m)
        {
            sender["card"] = m.MemberCard ?? "";
            sender["role"] = m.Permission switch { GroupMemberPermission.Owner => "owner", GroupMemberPermission.Admin => "admin", _ => "member" };
        }
        var result = new JsonObject {
            ["time"] = message.Time, ["self_id"] = selfId,
            ["post_type"] = message.Contact.Uin == selfId ? "message_sent" : "message",
            ["message_type"] = group ? "group" : "private", ["sub_type"] = group ? "normal" : message.Type == MessageType.Temp ? "group" : "friend",
            ["message_id"] = id, ["real_id"] = message.Sequence.ToString(), ["user_id"] = message.Contact.Uin,
            ["message"] = segments, ["raw_message"] = ToCq(segments), ["sender"] = sender,
        };
         if (group) { result["group_id"] = peer; result["anonymous"] = null; }
         else
         {
             result["target_id"] = peer; result["peer_id"] = peer;
             if (message.Type == MessageType.Temp) result["qq.temp_session"] = true;
         }
        return result;
    }

    public static JsonObject Segment(string type, object data) => new() { ["type"] = type, ["data"] = System.Text.Json.JsonSerializer.SerializeToNode(data) };
    public static string ToCq(JsonArray segments)
    {
        static string Escape(string text) => text.Replace("&", "&amp;").Replace("[", "&#91;").Replace("]", "&#93;");
        return string.Concat(segments.Select(segment => segment!["type"]!.GetValue<string>() == "text"
            ? Escape(segment["data"]!["text"]!.GetValue<string>())
            : $"[CQ:{segment["type"]!.GetValue<string>()}{string.Concat(segment["data"]!.AsObject().Select(field => $",{field.Key}={Escape(field.Value?.ToString() ?? "").Replace(",", "&#44;")}"))}]"));
    }
}
