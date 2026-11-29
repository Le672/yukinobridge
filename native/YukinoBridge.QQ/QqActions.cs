using System.Text.Json;
using System.Text.Json.Nodes;
using System.Diagnostics;
using Lagrange.Core.Common;
using Lagrange.Core.Common.Entity;
using Lagrange.Core.Common.Interface;
using Lagrange.Core.Message;
using Lagrange.Core.Message.Entities;

namespace YukinoBridge.QQ;

internal sealed partial class QqBridge
{
    internal static readonly string[] OutgoingSegments = ["text", "at", "reply", "image", "record", "video", "json", "forward", "node"];
    internal static readonly string[] Actions = [
        "get_status", "get_version_info", "get_login_info", "get_image", "can_send_image", "can_send_record",
        "send_private_msg", "send_group_msg", "send_msg", "delete_msg", "get_msg", "get_forward_msg",
        "send_group_forward_msg", "send_private_forward_msg", "send_forward_msg", "get_group_msg_history", "get_friend_msg_history",
        "get_friend_list", "get_stranger_info", "get_group_list", "get_group_info", "get_group_member_list", "get_group_member_info",
        "set_group_kick", "set_group_ban", "set_group_whole_ban", "set_group_card", "set_group_name", "set_group_leave", "set_group_special_title",
        "set_group_remark", "get_group_at_all_remain", "set_group_sign", "set_online_status", "set_qq_avatar",
        "group_poke", "friend_poke", "send_poke", "set_msg_emoji_like", "set_essence_msg", "delete_essence_msg",
        "get_group_root_files", "get_group_files_by_folder", "get_group_file_url", "upload_group_file", "upload_private_file",
        "delete_group_file", "create_group_file_folder", "delete_group_folder", "move_group_file", "rename_group_folder",
        "get_group_system_msg", "get_friend_system_msg", "set_group_add_request", "set_friend_add_request", "set_group_admin", "send_like",
        "rename_group_file", "rename_group_file_folder", "get_group_file_system_info", "get_cookies", "get_csrf_token", "get_credentials",
    ];

    private async Task<object?> Call(string action, JsonObject p)
    {
        if (!Actions.Contains(action, StringComparer.Ordinal)) throw new BridgeException(1404, $"Native QQ action is not implemented: {action}");
        if (action == "get_status") return new { online = context!.IsOnline && context.BotUin == selfId, good = context.IsOnline && context.BotUin == selfId };
        if (action == "get_version_info") return new { app_name = "YukinoBridge.QQ", app_version = "0.2.0", protocol_version = "v11", sdk = "Lagrange.Core/2.1.3" };
        if (action is "can_send_image" or "can_send_record") return new { yes = true };
        if (!context!.IsOnline || context.BotUin != selfId) throw new BridgeException(1503, "QQ account is offline or not authenticated", true, "admission", "offline");
        switch (action)
        {
             case "get_login_info": return new { user_id = selfId, nickname = context.BotInfo?.Name ?? "" };
             case "get_image":
                 string imageFile = p.Text("file");
                 var knownImage = index!.FindImage(imageFile);
                 // Resolve only an image observed by this account; never accept arbitrary paths/URLs.
                 var imageMessage = await Resolve(knownImage.MessageId, true);
                 codec!.Decode(imageMessage);
                 var refreshedImage = index.FindImage(imageFile);
                 if (string.IsNullOrEmpty(refreshedImage.Url)) throw new BridgeException(1404, "QQ image URL is unavailable");
                 return new { file = imageFile, url = refreshedImage.Url };
            case "send_private_msg": case "send_group_msg": case "send_msg":
            case "send_group_forward_msg": case "send_private_forward_msg": case "send_forward_msg":
                return await Send(action, p);
            case "get_msg": return codec!.Decode(await Resolve(checked((int)p.Number("message_id", max: int.MaxValue))));
            case "delete_msg": await context.RecallMessage(await Resolve(checked((int)p.Number("message_id", max: int.MaxValue)))); return null;
             case "get_forward_msg":
                string forwardId = p.Text(p["id"] is null ? "message_id" : "id");
                var forward = new MultiMsgEntity(forwardId);
                var forwardContext = index!.FindForward(forwardId);
                bool isGroup = p.Flag("is_group", forwardContext?.Group ?? true);
                var dummy = isGroup ? BotMessage.CreateCustomGroup(p.Number("group_id", forwardContext?.Peer ?? 1), selfId, "", 0, new MessageChain())
                    : BotMessage.CreateCustomFriend(selfId, "", forwardContext?.Peer ?? selfId, "", 0, new MessageChain());
                await forward.Postprocess(context, dummy);
                return new { messages = forward.Messages.Select(message => codec!.Decode(message)).ToArray() };
            case "get_group_msg_history":
                ulong end = p["message_seq"] is null ? checked((ulong)(await context.FetchGroupExtra(p.Number("group_id"))).LatestMessageSequence)
                    : checked((ulong)p.Number("message_seq", min: 1));
                ulong count = checked((ulong)p.Number("count", 20, 1, 100));
                var history = await context.GetGroupMessage(p.Number("group_id"), end >= count ? end - count + 1 : 1, end);
                return new { messages = history.Select(message => codec!.Decode(message)).ToArray() };
            case "get_friend_msg_history":
                var privateHistory = await context.GetRoamMessage(p.Number("user_id"), checked((uint)p.Number("time", DateTimeOffset.UtcNow.ToUnixTimeSeconds(), 0, uint.MaxValue)),
                    checked((uint)p.Number("count", 20, 1, 100)));
                return new { messages = privateHistory.Select(message => codec!.Decode(message)).ToArray() };
            case "get_friend_list": return (await context.FetchFriends(p.Flag("no_cache"))).Select(Friend).ToArray();
            case "get_stranger_info":
                var stranger = await context.FetchStranger(p.Number("user_id"));
                return new { user_id = stranger.Uin, nickname = stranger.Nickname, sex = Gender(stranger.Gender), age = stranger.Age,
                    level = stranger.Level, qid = stranger.QID, signature = stranger.PersonalSign };
            case "get_group_list": return (await context.FetchGroups(p.Flag("no_cache"))).Select(Group).ToArray();
            case "get_group_info":
                var targetGroup = (await context.FetchGroups(p.Flag("no_cache"))).FirstOrDefault(group => group.GroupUin == p.Number("group_id"));
                return targetGroup is null ? throw new BridgeException(1404, "Account is not a member of this group") : Group(targetGroup);
            case "get_group_member_list": return (await context.FetchMembers(p.Number("group_id"), p.Flag("no_cache"))).Select(Member).ToArray();
            case "get_group_member_info":
                var targetMember = (await context.FetchMembers(p.Number("group_id"), p.Flag("no_cache"))).FirstOrDefault(member => member.Uin == p.Number("user_id"));
                return targetMember is null ? throw new BridgeException(1404, "Group member not found") : Member(targetMember);
            case "set_group_kick": Ensure(await context.KickGroupMember(p.Number("group_id"), p.Number("user_id"), p.Flag("reject_add_request"), p.Text("reason", ""))); return null;
            case "set_group_admin":
                var member = (await context.FetchMembers(p.Number("group_id"))).FirstOrDefault(item => item.Uin == p.Number("user_id"))
                    ?? throw new BridgeException(1404, "Group member not found");
                await wire!.Oidb(0x1096, 1, QqWire.SetAdmin(p.Number("group_id"), member.Uid, p.Flag("enable", true))); return null;
            case "send_like":
                var likeTarget = await context.FetchStranger(p.Number("user_id"));
                await wire!.Oidb(0x7e5, 104, QqWire.Like(likeTarget.Uid, checked((uint)p.Number("times", 1, 1, 10)))); return null;
            case "set_group_ban": Ensure(await context.MuteGroupMember(p.Number("group_id"), p.Number("user_id"), checked((uint)p.Number("duration", 1800, 0, 2592000)))); return null;
            case "set_group_whole_ban": Ensure(await context.MuteGroupGlobal(p.Number("group_id"), p.Flag("enable", true))); return null;
            case "set_group_card": await context.GroupMemberRename(p.Number("group_id"), p.Number("user_id"), p.Text("card", "")); return null;
            case "set_group_name": await context.GroupRename(p.Number("group_id"), p.Text("group_name")); return null;
            case "set_group_leave":
                if (p.Flag("is_dismiss")) throw new BridgeException(1404, "Native driver does not implement group dissolution");
                await context.GroupQuit(p.Number("group_id")); return null;
            case "set_group_special_title":
                if (p.Number("duration", -1, -1) != -1) throw new BridgeException(1404, "Native driver does not implement title expiration");
                await context.GroupSetSpecialTitle(p.Number("group_id"), p.Number("user_id"), p.Text("special_title", "")); return null;
            case "set_group_remark": await context.RemarkGroup(p.Number("group_id"), p.Text("remark")); return null;
            case "get_group_at_all_remain":
                var remain = await context.GroupRemainAtAll(p.Number("group_id"));
                return new { can_at_all = remain.RemainAtAllCountForGroup > 0 && remain.RemainAtAllCountForUin > 0,
                    remain_at_all_count_for_group = remain.RemainAtAllCountForGroup, remain_at_all_count_for_uin = remain.RemainAtAllCountForUin };
            case "set_group_sign": return await context.GroupClockIn(p.Number("group_id"));
            case "set_online_status": Ensure(await context.SetStatus(checked((uint)p.Number("status", max: uint.MaxValue)))); return null;
            case "set_qq_avatar":
                using (var avatar = await media!.Read(p.Text("file"))) Ensure(await context.SetBotAvatar(avatar));
                return null;
            case "group_poke": await context.SendGroupNudge(p.Number("group_id"), p.Number("user_id")); return null;
            case "friend_poke": await context.SendFriendNudge(p.Number("user_id"), p.Number("target_id", p.Number("user_id"))); return null;
            case "send_poke":
                if (p["group_id"] is null) await context.SendFriendNudge(p.Number("user_id"), p.Number("user_id"));
                else await context.SendGroupNudge(p.Number("group_id"), p.Number("user_id"));
                return null;
            case "set_msg_emoji_like":
                var reference = index!.Find(checked((int)p.Number("message_id", max: int.MaxValue)));
                if (!reference.Group) throw new BridgeException(1400, "Message reaction requires a group message");
                await context.SetGroupReaction(reference.Peer, reference.Sequence, p["emoji_id"]?.ToString() ?? throw new BridgeException(1400, "Missing emoji_id"), p.Flag("set", true)); return null;
            case "set_essence_msg": await context.SetEssenceMessage(await Resolve(checked((int)p.Number("message_id", max: int.MaxValue)))); return null;
            case "delete_essence_msg": await context.RemoveEssenceMessage(await Resolve(checked((int)p.Number("message_id", max: int.MaxValue)))); return null;
            case "get_group_root_files": return await Files(p.Number("group_id"), "/");
            case "get_group_files_by_folder": return await Files(p.Number("group_id"), p.Text("folder_id"));
            case "get_group_file_url": return new { url = await context.GroupFSDownload(p.Number("group_id"), p.Text("file_id")) };
             case "upload_group_file":
                long groupUploadStarted = Stopwatch.GetTimestamp();
                using (var file = await media!.Read(p.Text("file")))
                {
                    double prepare = Stopwatch.GetElapsedTime(groupUploadStarted).TotalMilliseconds;
                    long submitted = Stopwatch.GetTimestamp();
                    var result = new { file_id = await context.SendGroupFile(p.Number("group_id"), file, p.Text("name"), p.Text("folder", "/")) };
                    return new ActionResult(result, prepare, Stopwatch.GetElapsedTime(submitted).TotalMilliseconds);
                }
             case "upload_private_file":
                long privateUploadStarted = Stopwatch.GetTimestamp();
                 using (var file = await media!.Read(p.Text("file")))
                 {
                     long user = p.Number("user_id");
                    double prepare = Stopwatch.GetElapsedTime(privateUploadStarted).TotalMilliseconds;
                    long submitted = Stopwatch.GetTimestamp();
                     var uploaded = await context.SendFriendFile(user, file, p.Text("name"));
                    return new ActionResult(new { message_id = index!.Remember(user, false, uploaded.Sequence, selfId, uploaded.Time) },
                        prepare, Stopwatch.GetElapsedTime(submitted).TotalMilliseconds);
                }
            case "delete_group_file": await context.GroupFSDelete(p.Number("group_id"), p.Text("file_id")); return null;
            case "create_group_file_folder": await context.GroupFSCreateFolder(p.Number("group_id"), p.Text("name"), p.Text("parent_id", "/")); return null;
            case "delete_group_folder": await context.GroupFSDeleteFolder(p.Number("group_id"), p.Text("folder_id")); return null;
            case "move_group_file":
                QqWire.Result(await wire!.Oidb(0x6d6, 5, QqWire.MoveFile(p.Number("group_id"), p.Text("file_id"), p.Text("parent_directory", "/"), p.Text("target_parent_directory"))), 6); return null;
            case "rename_group_file":
                QqWire.Result(await wire!.Oidb(0x6d6, 4, QqWire.RenameFile(p.Number("group_id"), p.Text("file_id"), p.Text("parent_directory", "/"), p.Text("new_name"))), 5); return null;
            case "rename_group_folder": case "rename_group_file_folder":
                await context.GroupFSRenameFolder(p.Number("group_id"), p.Text("folder_id"), p.Text(p["new_folder_name"] is null ? "new_name" : "new_folder_name")); return null;
            case "get_group_file_system_info":
                ulong groupCode = checked((ulong)p.Number("group_id"));
                var space = QqWire.Result(await wire!.Oidb(0x6d8, 3, new Proto().Nested(4, new Proto().UInt(1, groupCode).UInt(2, 7)), 1, 1), 4);
                var fileCount = QqWire.Result(await wire.Oidb(0x6d8, 2, new Proto().Nested(3, new Proto().UInt(1, groupCode).UInt(2, 7).UInt(3, 6)), 1, 1), 3);
                return new { file_count = Proto.UInt(fileCount, 4), limit_count = Proto.UInt(fileCount, 6), total_space = Proto.UInt(space, 4), used_space = Proto.UInt(space, 5) };
            case "get_cookies": case "get_credentials":
                string domain = p.Text("domain", "");
                if (domain.Length > 0 && (Uri.CheckHostName(domain) != UriHostNameType.Dns || !(domain == "qq.com" || domain.EndsWith(".qq.com", StringComparison.OrdinalIgnoreCase))))
                    throw new BridgeException(1400, "Cookie domain must be a qq.com domain");
                var cookies = domain.Length == 0 ? new Dictionary<string, string>() : await context.FetchCookies([domain]);
                string skey = System.Text.Encoding.UTF8.GetString(context.Keystore.WLoginSigs.SKey);
                string cookie = $"uin=o{selfId}; skey={skey}; p_uin=o{selfId}; p_skey={cookies.GetValueOrDefault(domain, "")}";
                return action == "get_credentials" ? new { cookies = cookie, csrf_token = Csrf(skey) } : (object)new { cookies = cookie };
            case "get_csrf_token": return new { token = Csrf(System.Text.Encoding.UTF8.GetString(context.Keystore.WLoginSigs.SKey)) };
            case "get_friend_system_msg":
                return (await context.FetchFriendRequests()).Select(request => new { user_id = request.SourceUin, comment = request.Comment, time = request.Time,
                    state = request.EventState.ToString(), qq_source = request.Source }).ToArray();
            case "get_group_system_msg":
                return (await context.FetchGroupNotifications(checked((ulong)p.Number("count", 50, 1, 100)))).Select(Notification).ToArray();
            case "set_group_add_request":
                var flag = ParseGroupFlag(p.Text("flag"), selfId);
                string subtype = p.Text(p["sub_type"] is null ? "type" : "sub_type");
                if (subtype != (flag.Type == BotGroupNotificationType.Invite ? "invite" : "add")) throw new BridgeException(1400, "Request sub_type does not match flag");
                await context.SetGroupNotification(flag.Group, flag.Sequence, flag.Type, flag.Filtered, p.Flag("approve", true) ? GroupNotificationOperate.Allow : GroupNotificationOperate.Deny, p.Text("reason", "")); return null;
            case "set_friend_add_request":
                if (p.Text("remark", "") != "") throw new BridgeException(1404, "Friend approval remark is not implemented; approve without remark");
                await approvalGate.WaitAsync();
                try
                {
                    string requestFlag = p.Text("flag"), uid = index!.FriendRequest(requestFlag);
                    await wire!.Oidb(0xb5d, 44, QqWire.ApproveFriend(uid, p.Flag("approve", true)));
                    index.CompleteFriendRequest(requestFlag); return null;
                }
                finally { approvalGate.Release(); }
            default: throw new BridgeException(1404, "Native action handler missing");
        }
    }

     private async Task<object> Send(string action, JsonObject p)
     {
         long preparationStarted = Stopwatch.GetTimestamp();
        bool group = action.Contains("group", StringComparison.Ordinal) || (!action.Contains("private", StringComparison.Ordinal) && (p.Text("message_type", "") == "group" || p["group_id"] is not null));
        long peer = p.Number(group ? "group_id" : "user_id");
        JsonNode? message = p["message"];
        if (action.Contains("forward", StringComparison.Ordinal))
        {
            var nodes = p["messages"] as JsonArray ?? throw new BridgeException(1400, "messages must be node segments");
            // A single multi-message entity is required: one entity per node produces multiple cards.
            var resources = new List<IDisposable>();
            try
            {
                var forwarded = new List<BotMessage>();
                foreach (var item in nodes)
                {
                    var node = item as JsonObject ?? throw new BridgeException(1400, "Invalid forward node");
                    if (node.Text("type") != "node") throw new BridgeException(1400, "Forward messages must contain node segments");
                    var data = node["data"] as JsonObject ?? throw new BridgeException(1400, "Invalid node data");
                    if (data["id"] is not null) forwarded.Add(await Resolve(checked((int)data.Number("id", max: int.MaxValue))));
                    else
                    {
                        var content = await codec!.Encode(data["content"], peer, group, resources, 1);
                        long sender = data.Number(data["user_id"] is null ? "uin" : "user_id");
                        string name = data.Text(data["nickname"] is null ? "name" : "nickname");
                        long time = data.Number("time", DateTimeOffset.UtcNow.ToUnixTimeSeconds(), 0);
                        forwarded.Add(group ? BotMessage.CreateCustomGroup(peer, sender, name, time, content)
                            : BotMessage.CreateCustomFriend(sender, name, peer, "", time, content));
                    }
                }
                if (forwarded.Count is 0 or > 100) throw new BridgeException(1400, "Forward must contain 1 to 100 nodes");
                 var chain = new MessageBuilder().MultiMsg(forwarded).Build();
                 double prepare = Stopwatch.GetElapsedTime(preparationStarted).TotalMilliseconds;
                 long submitted = Stopwatch.GetTimestamp();
                 var sent = group ? await context!.SendGroupMessage(peer, chain) : await context!.SendFriendMessage(peer, chain);
                string? forwardId = ((MultiMsgEntity)chain[0]).ResId;
                index!.RememberForward(forwardId, peer, group);
                return new ActionResult(new { message_id = index.Remember(sent, selfId), forward_id = forwardId },
                    prepare, Stopwatch.GetElapsedTime(submitted).TotalMilliseconds);
            }
            finally { foreach (var resource in resources) resource.Dispose(); }
        }
        else
        {
            var resources = new List<IDisposable>();
            try
            {
                 var chain = await codec!.Encode(message, peer, group, resources);
                 double prepare = Stopwatch.GetElapsedTime(preparationStarted).TotalMilliseconds;
                 long submitted = Stopwatch.GetTimestamp();
                var sent = group ? await context!.SendGroupMessage(peer, chain) : await context!.SendFriendMessage(peer, chain);
                return new ActionResult(new { message_id = index!.Remember(sent, selfId) }, prepare, Stopwatch.GetElapsedTime(submitted).TotalMilliseconds);
            }
            finally { foreach (var resource in resources) resource.Dispose(); }
        }
    }

    private async Task<object> Files(long group, string folder)
    {
        var entries = await context!.FetchGroupFSList(group, folder);
        return new {
            files = entries.OfType<BotFileEntry>().Select(file => new { group_id = group, file_id = file.FileId, file_name = file.FileName,
                file_size = file.FileSize, upload_time = file.UploadedTime, dead_time = file.ExpireTime, modify_time = file.ModifiedTime,
                download_times = file.DownloadedTimes, uploader = file.UploaderUin, parent_directory = file.ParentDirectory }).ToArray(),
            folders = entries.OfType<BotFolderEntry>().Select(directory => new { group_id = group, folder_id = directory.FolderId,
                folder_name = directory.FolderName, create_time = directory.CreateTime, creator = directory.CreatorUin,
                total_file_count = directory.TotalFileCount }).ToArray(),
        };
    }

    internal static (long Group, ulong Sequence, BotGroupNotificationType Type, bool Filtered) ParseGroupFlag(string flag, long account)
    {
        var parts = flag.Split(':');
        if (parts.Length != 6 || parts[0] != "sbq1" || !long.TryParse(parts[1], out long owner) || owner != account ||
            !long.TryParse(parts[2], out long group) || group <= 0 || !ulong.TryParse(parts[3], out ulong sequence) ||
            parts[4] is not ("1" or "22") || parts[5] is not ("0" or "1")) throw new BridgeException(1400, "Invalid or wrong-account group request flag");
        return (group, sequence, (BotGroupNotificationType)int.Parse(parts[4]), parts[5] == "1");
    }

    private object Notification(BotGroupNotificationBase request) => new { group_id = request.GroupUin, user_id = request.TargetUin,
        sub_type = request.Type == BotGroupNotificationType.Invite ? "invite" : "add", type = request.Type.ToString(),
        flag = GroupFlag(request), comment = request is BotGroupJoinNotification join ? join.Comment : "" };
    private string GroupFlag(BotGroupNotificationBase request) => $"sbq1:{selfId}:{request.GroupUin}:{request.Sequence}:{(int)request.Type}:{(request is BotGroupJoinNotification { IsFiltered: true } or BotGroupInviteNotification { IsFiltered: true } ? 1 : 0)}";
    private static object Friend(BotFriend friend) => new { user_id = friend.Uin, nickname = friend.Nickname, remark = friend.Remarks };
    private static object Group(BotGroup group) => new { group_id = group.GroupUin, group_name = group.GroupName, member_count = group.MemberCount, max_member_count = group.MaxMember };
    private static string Gender(BotGender gender) => gender.ToString().ToLowerInvariant() switch { "male" => "male", "female" => "female", _ => "unknown" };
    private static object Member(BotGroupMember member) => new { group_id = member.Group.GroupUin, user_id = member.Uin, nickname = member.Nickname,
        card = member.MemberCard ?? "", sex = Gender(member.Gender), age = member.Age, join_time = member.JoinTime, last_sent_time = member.LastMsgTime,
        level = member.GroupLevel.ToString(), role = member.Permission switch { GroupMemberPermission.Owner => "owner", GroupMemberPermission.Admin => "admin", _ => "member" },
        title = member.SpecialTitle ?? "", shut_up_timestamp = member.ShutUpTimestamp };
    private static void Ensure(bool success) { if (!success) throw new BridgeException(1502, "QQ rejected the operation"); }
    private static int Csrf(string key)
    {
        uint hash = 5381;
        foreach (char value in key) hash = unchecked(hash * 33 + value);
        return (int)(hash & 0x7fffffff);
    }
}
