using System.Reflection;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Lagrange.Core.Events.EventArgs;

namespace YukinoBridge.QQ;

// Only allowlisted metadata enters this channel. SDK messages, URLs and credentials never do.
internal sealed class LoginDiagnostics(Action<JsonObject> publish, Func<long>? clock = null)
{
    internal const string Prefix = "YUKINOBRIDGE_QQ_DIAGNOSTIC ";
    internal const int Capacity = 64;
    internal const long RetentionMs = 30 * 60 * 1000;
    private readonly object gate = new();
    private readonly Func<long> now = clock ?? (() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
    private readonly List<JsonObject> events = [];
    private string? attemptId;
    private long startedAt, sequence;
    private JsonObject? latest, lastFailure;
    private bool completed;
    internal bool Completed { get { lock (gate) return completed; } }

    internal string QrStatus(BotQrCodeQueryEvent.TransEmpState state)
    {
        (string auth, string stage) = state switch {
            BotQrCodeQueryEvent.TransEmpState.WaitingForScan => ("qr", "qr_pending"),
            BotQrCodeQueryEvent.TransEmpState.WaitingForConfirm => ("confirm", "confirmation_pending"),
            BotQrCodeQueryEvent.TransEmpState.Confirmed => ("connecting", "authenticating"),
            BotQrCodeQueryEvent.TransEmpState.CodeExpired => ("expired", "timeout"),
            BotQrCodeQueryEvent.TransEmpState.Canceled => ("canceled", "canceled"), _ => ("failed", "unknown") };
        Record(stage, "qr_query", (int)state); return auth;
    }

    internal void Begin()
    {
        lock (gate)
        {
            attemptId = Guid.NewGuid().ToString("N")[..12]; startedAt = now(); sequence = 0;
            events.Clear(); latest = lastFailure = null; completed = false;
            Record("connecting", "attempt");
        }
    }

    internal void Record(string stage, string source, int? code = null, string? exceptionType = null)
    {
        lock (gate)
        {
            if (attemptId is null) return;
            // Delayed polling must not reactivate a completed login attempt.
            if (completed && stage is "qr_pending" or "confirmation_pending" or "authenticating") return;
            if (latest?.Text("stage") == stage && latest.Text("source") == source
                && latest["code"]?.GetValue<int>() == code && latest["exceptionType"]?.GetValue<string>() == exceptionType) return;
            long time = now();
            string? revision = typeof(LoginDiagnostics).Assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion.Split('+').ElementAtOrDefault(1);
            var entry = new JsonObject {
                ["attemptId"] = attemptId, ["sequence"] = ++sequence, ["startedAt"] = startedAt,
                ["time"] = time, ["elapsedMs"] = Math.Max(0, time - startedAt), ["stage"] = stage, ["source"] = source,
                ["code"] = code, ["exceptionType"] = exceptionType, ["sdkVersion"] = "Lagrange.Core/2.1.3",
                ["bridgeVersion"] = "0.2.2", ["buildCommit"] = revision is not null && Regex.IsMatch(revision, "^[0-9a-f]{40}$") ? revision : null,
                ["os"] = OperatingSystem.IsWindows() ? "windows" : OperatingSystem.IsLinux() ? "linux" : OperatingSystem.IsMacOS() ? "macos" : "unknown",
            };
            latest = entry; events.Add(entry);
            if (events.Count > Capacity) events.RemoveAt(0);
            int priority = FailurePriority(stage);
            if (priority > 0 && priority >= FailurePriority(lastFailure?.Text("stage"))) lastFailure = entry;
            if (priority > 0 || stage == "online") completed = true;
            publish((JsonObject)entry.DeepClone());
        }
    }

    internal void Finish(bool success)
    {
        lock (gate) { if (!success && !completed) Record("unknown", "attempt"); }
    }

    internal void Cancel()
    {
        lock (gate) { if (!completed) Record("canceled", "attempt"); }
    }

    internal JsonObject? Snapshot()
    {
        lock (gate)
        {
            if (latest is null) return null;
            if (now() - latest.Number("time") >= RetentionMs)
            {
                attemptId = null; latest = lastFailure = null; events.Clear(); return null;
            }
            var snapshot = (JsonObject)latest.DeepClone();
            snapshot["lastFailure"] = lastFailure?.DeepClone();
            snapshot["events"] = new JsonArray(events.Select(entry => (JsonNode)entry.DeepClone()).ToArray());
            snapshot["truncated"] = sequence > Capacity;
            return snapshot;
        }
    }

    private static int FailurePriority(string? stage) => stage switch {
        "login_rejected" or "wrong_account" => 4, "sdk_error" or "signing_error" => 3,
        "timeout" or "canceled" => 2, "unknown" => 1, _ => 0,
    };
}
