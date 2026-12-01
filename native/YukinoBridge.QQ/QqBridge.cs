using System.Text.Json;
using System.Text.Json.Nodes;
using Lagrange.Core;
using Lagrange.Core.Common;
using Lagrange.Core.Common.Entity;
using Lagrange.Core.Common.Interface;
using Lagrange.Core.Events.EventArgs;
using Lagrange.Core.Message;
using Lagrange.Core.Message.Entities;

namespace YukinoBridge.QQ;

internal sealed partial class QqBridge(Action<object> emit) : IDisposable
{
    private BotContext? context;
    private SessionVault? vault;
    private MessageIndex? index;
    private MediaSource? media;
    private MessageCodec? codec;
    private QqWire? wire;
    private QqSignProvider? signer;
    private long selfId;
    private readonly object stateLock = new();
    private readonly SemaphoreSlim loginGate = new(1);
    private readonly SemaphoreSlim approvalGate = new(1);
    private readonly SemaphoreSlim writeGate = new(1);
    private CancellationTokenSource? loginCancellation;
    private Task? loginTask;
    private JsonObject auth = new() { ["state"] = "stopped" };
    private readonly LoginDiagnostics diagnostics = new(entry => Console.Error.WriteLine(LoginDiagnostics.Prefix + entry.ToJsonString()));
    private bool disposed;

    public Task<object?> Handle(JsonObject frame)
    {
        string method = frame.Text("method");
        var data = frame["params"] as JsonObject ?? new JsonObject();
        if (method == "initialize") return Initialize(data);
        if (context is null) throw new BridgeException(1503, "QQ driver is not initialized");
        return method switch {
            "auth.status" => Task.FromResult<object?>(AuthStatus()),
            "auth.login" => Login(data),
            "auth.captcha" => Task.FromResult(Challenge("captcha", data)),
            "auth.sms" => Task.FromResult(Challenge("sms", data)),
            "auth.logout" => Logout(),
            "action" => HandleAction(data.Text("action"), data["params"] as JsonObject ?? new JsonObject()),
            _ => throw new BridgeException(1404, "Unknown QQ IPC method"),
        };
    }

    private async Task<object?> Initialize(JsonObject options)
    {
        if (context is not null) throw new BridgeException(1409, "QQ driver is already initialized");
        selfId = options.Number("selfId");
        string directory = Path.GetFullPath(options.Text("dataDirectory"));
        vault = new SessionVault(directory, options.Text("sessionKeyEnv"), selfId);
        index = new MessageIndex(directory);
        var roots = (options["mediaRoots"] as JsonArray ?? []).Select(root => Path.GetFullPath(root!.GetValue<string>())).ToArray();
        string[]? origins = options["mediaUrlOrigins"] is JsonArray urls ? urls.Select(url => url!.GetValue<string>()).ToArray() : null;
        media = new MediaSource(roots, checked((int)options.Number("maxMediaBytes", 64 * 1024 * 1024, 1024, 512 * 1024 * 1024)), origins,
            options.Number("maxActionMediaBytes", 256 * 1024 * 1024, 1024, 1024 * 1024 * 1024));
        var keystore = vault.Load();
        signer = new QqSignProvider(options, error => {
            if (!disposed && loginCancellation is { IsCancellationRequested: false } && !diagnostics.Completed)
            {
                diagnostics.Record("signing_error", "signer", error.HttpStatus, nameof(QqSigningException));
                SetAuth("failed");
                CancelLogin();
            }
        }, keystore: keystore);
        context = BotFactory.Create(new BotConfig { Protocol = Protocols.Linux, AutoReconnect = true, AutoReLogin = false,
            LogLevel = LogLevel.Warning, SignProvider = signer }, keystore);
        codec = new MessageCodec(index, media, selfId, id => Resolve(id));
        wire = new QqWire(context);
        RegisterEvents();
        SetAuth("offline");
        if (options.Flag("autoLogin")) await Login(new JsonObject());
        return new { protocol = "YukinoBridge.QQ/1", sdk = "Lagrange.Core/2.1.3", actions = Actions, messageSegments = OutgoingSegments, auth = AuthStatus() };
    }

    private async Task<object?> HandleAction(string action, JsonObject parameters)
    {
        bool write = System.Text.RegularExpressions.Regex.IsMatch(action, "^(?:send_|upload_|set_|delete_|create_|move_|rename_)") || action.EndsWith("_poke", StringComparison.Ordinal);
        if (!write) return await Call(action, parameters);
        if (!await writeGate.WaitAsync(0)) throw new BridgeException(1429, "A native write is still executing", true, "admission", "in_flight", 250);
        try { return await Call(action, parameters); }
        finally { writeGate.Release(); }
    }

    private JsonObject AuthStatus()
    {
        lock (stateLock)
        {
            var status = (JsonObject)auth.DeepClone(); status["diagnostics"] = diagnostics.Snapshot(); return status;
        }
    }
    private object? Challenge(string type, JsonObject input)
    {
        if (AuthStatus().Text("state") != type) throw new BridgeException(1409, "QQ is not waiting for this verification step");
        bool accepted = type == "captcha" ? context!.SubmitCaptcha(input.Text("ticket"), input.Text("randstr")) : context!.SubmitSMSCode(input.Text("code"));
        if (!accepted) throw new BridgeException(1409, "QQ verification step expired");
        return new { accepted };
    }
    private void SetAuth(string state, JsonObject? details = null)
    {
        lock (stateLock)
        {
            auth = details ?? new JsonObject();
            auth["state"] = state; auth["selfId"] = selfId; auth["updatedAt"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            emit(new { type = "state", state, connected = state == "online" });
        }
    }

    private async Task<object?> Login(JsonObject options)
    {
        await loginGate.WaitAsync();
        try
        {
            if (context!.IsOnline) return AuthStatus();
            if (loginTask is { IsCompleted: false }) throw new BridgeException(1409, "A login attempt is already running");
            loginCancellation?.Dispose(); loginCancellation = new CancellationTokenSource();
            string? password = options["password"] is null ? null : options.Text("password");
            diagnostics.Begin();
            SetAuth("connecting");
            loginTask = LoginCore(password, loginCancellation.Token);
            return AuthStatus();
        }
        finally { loginGate.Release(); }
    }

    private async Task LoginCore(string? password, CancellationToken token)
    {
        try
        {
            bool success = password is null ? await context!.Login(token) : await context!.Login(selfId, password, token);
            if (!token.IsCancellationRequested)
            {
                diagnostics.Finish(success);
                if (!success && AuthStatus().Text("state") is not ("wrong_account" or "failed" or "expired" or "canceled")) SetAuth("failed");
            }
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
        catch (Exception error)
        {
            if (!disposed && !token.IsCancellationRequested)
            { diagnostics.Record("sdk_error", "sdk", exceptionType: error.GetType().Name); SetAuth("failed"); }
        }
    }

    private async Task<object?> Logout()
    {
        CancelLogin();
        diagnostics.Cancel();
        if (context!.IsOnline) await context.Logout();
        SetAuth("offline"); return AuthStatus();
    }
    public void CancelLogin() => loginCancellation?.Cancel();

    private void RegisterEvents()
    {
        void Register<T>(Action<T> handle) where T : Lagrange.Core.Events.EventBase => context!.EventInvoker.RegisterEvent<T>((_, evt) => {
            try { if (!disposed) handle(evt); }
            catch (Exception error) {
                if (loginCancellation is { IsCancellationRequested: false } && !diagnostics.Completed)
                { diagnostics.Record("sdk_error", "sdk", exceptionType: error.GetType().Name); SetAuth("failed"); }
                else Console.Error.WriteLine($"QQ event failed ({typeof(T).Name}/{error.GetType().Name})");
            }
        });
        void RegisterLogin<T>(Action<T> handle) where T : Lagrange.Core.Events.EventBase => Register<T>(evt => {
            if (loginCancellation is { IsCancellationRequested: false }) handle(evt);
        });
        RegisterLogin<BotQrCodeEvent>(evt => {
            if (diagnostics.Completed) return;
            diagnostics.Record("qr_pending", "qr");
            SetAuth("qr", new JsonObject { ["url"] = evt.Url, ["qrImage"] = "data:image/png;base64," + Convert.ToBase64String(evt.Image) });
        });
        RegisterLogin<BotQrCodeQueryEvent>(evt => {
            if (diagnostics.Completed && evt.State is BotQrCodeQueryEvent.TransEmpState.WaitingForScan
                or BotQrCodeQueryEvent.TransEmpState.WaitingForConfirm or BotQrCodeQueryEvent.TransEmpState.Confirmed) return;
            string state = diagnostics.QrStatus(evt.State);
            JsonObject? details = state is "qr" or "confirm" ? AuthStatus() : null;
            details?.Remove("diagnostics"); SetAuth(state, details);
        });
        RegisterLogin<BotCaptchaEvent>(evt => { diagnostics.Record("captcha", "verification"); SetAuth("captcha", new JsonObject { ["url"] = evt.CaptchaUrl }); });
        RegisterLogin<BotNewDeviceVerifyEvent>(evt => { diagnostics.Record("device", "verification"); SetAuth("device", new JsonObject { ["url"] = evt.Url }); });
        RegisterLogin<BotSMSEvent>(evt => { diagnostics.Record("sms", "verification"); SetAuth("sms", new JsonObject { ["url"] = evt.Url }); });
        RegisterLogin<BotLoginEvent>(evt => {
            diagnostics.Record(evt.Success ? "authenticating" : "login_rejected", "login", evt.State);
            if (!evt.Success) SetAuth("failed", new JsonObject { ["code"] = evt.State });
        });
        Register<BotOnlineEvent>(_ => {
            if (loginCancellation?.IsCancellationRequested == true) return;
            if (context!.BotUin != selfId) { diagnostics.Record("wrong_account", "online"); SetAuth("wrong_account"); CancelLogin(); context.Dispose(); return; }
            diagnostics.Record("online", "online");
            SetAuth("online"); Publish(new JsonObject { ["post_type"] = "meta_event", ["meta_event_type"] = "lifecycle", ["sub_type"] = "enable" });
        });
        Register<BotOfflineEvent>(evt => {
            if (loginCancellation?.IsCancellationRequested == true) return;
            if (!diagnostics.Completed) diagnostics.Record("unknown", "offline", (int)evt.Reason);
            SetAuth(evt.Reason == BotOfflineEvent.Reasons.Disconnected ? "reconnecting" : "login_required");
        });
        Register<BotRefreshKeystoreEvent>(evt => { _ = SaveSession(evt.Keystore); });
        Register<BotMessageEvent>(evt => { if (context!.BotUin == selfId) Publish(codec!.Decode(evt.Message)); });
        Register<BotGroupRecallEvent>(evt => Publish(new JsonObject { ["post_type"] = "notice", ["notice_type"] = "group_recall", ["group_id"] = evt.GroupUin,
            ["user_id"] = evt.AuthorUin, ["operator_id"] = evt.OperatorUin, ["message_id"] = index!.Remember(evt.GroupUin, true, evt.Sequence) }));
        Register<BotFriendRecallEvent>(evt => Publish(new JsonObject { ["post_type"] = "notice", ["notice_type"] = "friend_recall", ["user_id"] = evt.AuthorUin,
            ["message_id"] = index!.Remember(evt.PeerUin, false, evt.Sequence, evt.AuthorUin) }));
        Register<BotGroupMemberIncreaseEvent>(evt => Publish(new JsonObject { ["post_type"] = "notice", ["notice_type"] = "group_increase", ["sub_type"] = "approve",
            ["group_id"] = evt.GroupUin, ["user_id"] = evt.MemberUin, ["operator_id"] = evt.OperatorUin == 0 ? evt.InvitorUin : evt.OperatorUin }));
        Register<BotGroupMemberDecreaseEvent>(evt => Publish(new JsonObject { ["post_type"] = "notice", ["notice_type"] = "group_decrease",
            ["sub_type"] = evt.OperatorUin is null || evt.OperatorUin == evt.UserUin ? "leave" : evt.UserUin == selfId ? "kick_me" : "kick",
            ["group_id"] = evt.GroupUin, ["user_id"] = evt.UserUin, ["operator_id"] = evt.OperatorUin ?? evt.UserUin }));
        Register<BotGroupNudgeEvent>(evt => Publish(new JsonObject { ["post_type"] = "notice", ["notice_type"] = "notify", ["sub_type"] = "poke",
            ["group_id"] = evt.GroupUin, ["user_id"] = evt.OperatorUin, ["target_id"] = evt.TargetUin }));
        Register<BotGroupReactionEvent>(evt => Publish(new JsonObject { ["post_type"] = "notice", ["notice_type"] = "group_msg_emoji_like",
            ["group_id"] = evt.TargetGroupUin, ["user_id"] = evt.OperatorUin, ["message_id"] = index!.Remember(evt.TargetGroupUin, true, evt.TargetSequence),
            ["is_add"] = evt.IsAdd, ["emoji_id"] = evt.Code, ["count"] = evt.CurrentCount }));
        Register<BotGroupJoinNotificationEvent>(evt => Publish(new JsonObject { ["post_type"] = "request", ["request_type"] = "group", ["sub_type"] = "add",
            ["group_id"] = evt.Notification.GroupUin, ["user_id"] = evt.Notification.TargetUin, ["comment"] = evt.Notification.Comment,
            ["flag"] = GroupFlag(evt.Notification) }));
        Register<BotGroupInviteNotificationEvent>(evt => Publish(new JsonObject { ["post_type"] = "request", ["request_type"] = "group", ["sub_type"] = "invite",
            ["group_id"] = evt.Notification.GroupUin, ["user_id"] = evt.Notification.InviterUin, ["comment"] = "",
            ["flag"] = GroupFlag(evt.Notification) }));
        Register<BotFriendRequestEvent>(evt => Publish(new JsonObject { ["post_type"] = "request", ["request_type"] = "friend", ["user_id"] = evt.InitiatorUin,
            ["comment"] = evt.Message, ["flag"] = index!.RememberFriendRequest(evt.InitiatorUin, evt.InitiatorUid) }));
    }

    private async Task SaveSession(BotKeystore keystore)
    {
        try { await vault!.Save(keystore); }
        catch (Exception error) { Console.Error.WriteLine($"Session persistence failed ({error.GetType().Name})"); if (!disposed) SetAuth("session_error"); }
    }

    private void Publish(JsonObject evt)
    {
        if (context?.BotUin != selfId || disposed) return;
        evt["self_id"] = selfId;
        evt["time"] ??= DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        emit(new { type = "event", @event = evt });
    }

    private async Task<BotMessage> Resolve(int id, bool refresh = false)
    {
        var reference = index!.Find(id);
        if (!refresh && index.Cached(id) is { } cached) return cached;
        var messages = reference.Group
            ? await context!.GetGroupMessage(reference.Peer, reference.Sequence, reference.Sequence)
            : await context!.GetC2CMessage(reference.Peer, reference.Sequence, reference.Sequence);
        var message = messages.FirstOrDefault(item => item.Sequence == reference.Sequence && (reference.Group || reference.Sender == 0 || item.Contact.Uin == reference.Sender))
            ?? throw new BridgeException(1404, "QQ no longer has this message");
        index.Remember(message, selfId); return message;
    }

    public void Dispose()
    {
        disposed = true; CancelLogin(); context?.Dispose(); signer?.Dispose(); media?.Dispose(); index?.Dispose();
        // Vault operations are serialized; process shutdown bounds any outstanding save.
        if (loginTask is null || loginTask.IsCompleted) { vault?.Dispose(); loginCancellation?.Dispose(); }
    }
}
