using System.Net.Http.Headers;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Lagrange.Core.Common;

namespace YukinoBridge.QQ;

// HTTP failures must throw before PacketContext can build or send an unsigned packet.
internal sealed class QqSignProvider : BotSignProvider, IDisposable
{
    private const int ResponseLimit = 64 * 1024;
    private readonly HttpClient client;
    private readonly Uri endpoint;
    private readonly int timeoutMs;
    private readonly Action<QqSigningException> failed;
    private readonly BotKeystore? v2Keystore;
    private readonly long selfId;
    private readonly string qua;

    // Use the pinned SDK's exact command set, as its own Milky HttpSigner does.
    // Native self-tests validate this accessor before an SDK upgrade can be released.
    [UnsafeAccessor(UnsafeAccessorKind.StaticField, Name = "WhiteListCommand")]
    private static extern ref HashSet<string> Commands([UnsafeAccessorType("Lagrange.Core.Common.DefaultBotSignProvider, Lagrange.Core")] object? _);

    internal QqSignProvider(JsonObject options, Action<QqSigningException> failed, HttpMessageHandler? handler = null,
        BotKeystore? keystore = null)
    {
        var appInfo = BotAppInfo.ProtocolToAppInfo[Protocols.Linux];
        qua = appInfo.Qua;
        string protocol = options.Text("signServerProtocol", "legacy");
        bool v2 = protocol == "lagrange-v2";
        if (protocol is not ("legacy" or "lagrange-v2")) throw new BridgeException(1400, "Unknown signing protocol");
        string url = options["signServerUrl"]?.GetValue<string>() ?? $"https://sign.lagrangecore.org/api/sign/{appInfo.AppClientVersion}";
        if (!Uri.TryCreate(url, UriKind.Absolute, out var parsed) || parsed.Scheme is not ("http" or "https")
            || parsed.UserInfo.Length != 0 || parsed.Fragment.Length != 0)
            throw new BridgeException(1400, "Invalid signing server URL");
        endpoint = parsed;
        timeoutMs = checked((int)options.Number("signServerTimeoutMs", 10000, 1000, 60000));
        this.failed = failed;
        string? token = null;
        if (options["signServerTokenEnv"] is not null)
        {
            string name = options.Text("signServerTokenEnv");
            if (options["signServerUrl"] is null || name == options.Text("sessionKeyEnv"))
                throw new BridgeException(1400, "Signing credentials require an explicit URL and a separate secret");
            token = Environment.GetEnvironmentVariable(name);
            if (string.IsNullOrWhiteSpace(token) || token.Length > 8192 || token.Contains('\r') || token.Contains('\n'))
                throw new BridgeException(1400, "Signing server token environment variable is missing or invalid");
        }
        if (v2)
        {
            if (options["signServerUrl"] is null || token is null || (endpoint.Scheme != "https" && endpoint.Host is not ("127.0.0.1" or "[::1]")))
                throw new BridgeException(1400, "Lagrange V2 requires an explicit HTTPS signing URL and a bound token");
            if (keystore?.Guid.Length != 16 || string.IsNullOrWhiteSpace(qua))
                throw new BridgeException(1400, "Lagrange V2 requires a valid SDK device identifier and client profile");
            selfId = options.Number("selfId");
            v2Keystore = keystore;
        }
        client = new HttpClient(handler ?? new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false }) {
            Timeout = Timeout.InfiniteTimeSpan,
        };
        if (token is not null) client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", token);
    }

    public override bool IsWhiteListCommand(string cmd) => Commands(null).Contains(cmd);

    public override async Task<SsoSecureInfo?> GetSecSign(long uin, string cmd, int seq, ReadOnlyMemory<byte> body)
    {
        int? status = null;
        try
        {
            bool v2 = v2Keystore is not null;
            // QR login sends signed packets before the SDK has assigned its UIN.
            // Use the account selected in configuration, and reject a different account before sending to the signer.
            if (v2 && ((uin != 0 && uin != selfId) || v2Keystore!.Guid.Length != 16)) throw new QqSigningException(null);
            var payload = v2 ? new JsonObject {
                ["command"] = cmd, ["seq"] = seq, ["body"] = Convert.ToHexStringLower(body.Span),
                ["uin"] = selfId, ["guid"] = Convert.ToHexStringLower(v2Keystore!.Guid), ["qua"] = qua,
            } : new JsonObject { ["cmd"] = cmd, ["seq"] = seq, ["src"] = Convert.ToHexString(body.Span) };
            using var budget = new CancellationTokenSource(timeoutMs);
            using var request = new HttpRequestMessage(HttpMethod.Post, endpoint) {
                Content = new StringContent(payload.ToJsonString(), Encoding.UTF8, "application/json"),
            };
            using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, budget.Token);
            status = (int)response.StatusCode;
            if (!response.IsSuccessStatusCode) throw new QqSigningException(status);
            if (response.Content.Headers.ContentLength > ResponseLimit) throw new QqSigningException(status);
            using var stream = await response.Content.ReadAsStreamAsync(budget.Token);
            using var content = new MemoryStream();
            byte[] buffer = new byte[4096];
            int count;
            while ((count = await stream.ReadAsync(buffer, budget.Token)) != 0)
            {
                if (content.Length + count > ResponseLimit) throw new QqSigningException(status);
                content.Write(buffer, 0, count);
            }
            var root = JsonNode.Parse(content.ToArray())?.AsObject() ?? throw new QqSigningException(status);
            if ((v2 || root["code"] is not null) && root["code"]?.GetValue<int>() != 0) throw new QqSigningException(status);
            var value = root["value"]?.AsObject() ?? throw new QqSigningException(status);
            return new SsoSecureInfo {
                SecSign = Hex(value, v2 ? "sec_sign" : "sign", status, required: true),
                SecToken = Hex(value, v2 ? "sec_token" : "token", status),
                SecExtra = Hex(value, v2 ? "sec_extra" : "extra", status),
            };
        }
        catch (Exception error) when (error is QqSigningException or HttpRequestException or OperationCanceledException
            or JsonException or FormatException or InvalidOperationException or IOException)
        {
            // Never attach the HTTP exception, URL, response body, packet or credentials.
            var safe = error as QqSigningException ?? new QqSigningException(status);
            failed(safe);
            throw safe;
        }
    }

    private static byte[] Hex(JsonObject value, string name, int? status, bool required = false)
    {
        if (value[name] is not JsonValue node || !node.TryGetValue<string>(out string? text)
            || text is null || text.Length > 8192 || (required && text.Length == 0)) throw new QqSigningException(status);
        return Convert.FromHexString(text);
    }

    public void Dispose() => client.Dispose();
}

internal sealed class QqSigningException(int? httpStatus) : Exception("QQ signing service failed; check the configured service and protocol version")
{
    internal int? HttpStatus { get; } = httpStatus;
}
