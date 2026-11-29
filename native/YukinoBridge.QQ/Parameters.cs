using System.Text.Json.Nodes;

namespace YukinoBridge.QQ;

internal sealed record ActionResult(object? Data, double MediaPreparationMs, double SdkMs);

internal sealed class BridgeException(int code, string message, bool? rejected = null, string phase = "submit", string? reason = null, int? retryAfterMs = null) : Exception(message)
{
    public int Code { get; } = code;
    public bool Rejected { get; } = rejected ?? code < 1500;
    public string Phase { get; } = phase;
    public string? Reason { get; } = reason;
    public int? RetryAfterMs { get; } = retryAfterMs;
}

internal static class Parameters
{
    public static string Text(this JsonObject value, string name, string? fallback = null)
    {
        if (value[name] is null) return fallback ?? throw new BridgeException(1400, $"Missing {name}");
        if (value[name] is JsonValue scalar && scalar.TryGetValue<string>(out var text)) return text;
        throw new BridgeException(1400, $"{name} must be a string");
    }

    public static long Number(this JsonObject value, string name, long? fallback = null, long min = 1, long max = 9007199254740991)
    {
        if (value[name] is null) return fallback ?? throw new BridgeException(1400, $"Missing {name}");
        string text = value[name]!.ToJsonString().Trim('"');
        if (!long.TryParse(text, out long number) || number < min || number > max) throw new BridgeException(1400, $"Invalid {name}");
        return number;
    }

    public static bool Flag(this JsonObject value, string name, bool fallback = false)
    {
        if (value[name] is null) return fallback;
        if (value[name] is JsonValue scalar && scalar.TryGetValue<bool>(out bool result)) return result;
        throw new BridgeException(1400, $"{name} must be a boolean");
    }
}
