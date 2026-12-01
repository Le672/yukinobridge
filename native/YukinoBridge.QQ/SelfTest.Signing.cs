using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.Json.Nodes;
using Lagrange.Core.Common;

namespace YukinoBridge.QQ;

internal static partial class SelfTest
{
    private const string SignedResponse = "{\"code\":0,\"value\":{\"sign\":\"aAbB\",\"token\":\"Cc\",\"extra\":\"\"}}";

    private static void TestSigning()
    {
        const string variable = "YUKINOBRIDGE_SIGNING_SELF_TEST_TOKEN";
        string? previous = Environment.GetEnvironmentVariable(variable);
        Environment.SetEnvironmentVariable(variable, "private-signing-token");
        try
        {
            var options = new JsonObject {
                ["signServerUrl"] = "http://127.0.0.1:12345/sign", ["signServerTokenEnv"] = variable,
                ["sessionKeyEnv"] = "YUKINOBRIDGE_SELF_TEST_KEY",
            };
            int calls = 0;
            using (var signer = new QqSignProvider(options, _ => throw new Exception("Unexpected signing failure"), new SignHandler(async (request, _) => {
                calls++;
                Assert(request.Method == HttpMethod.Post && request.RequestUri?.AbsolutePath == "/sign", "configured signing endpoint");
                Assert(request.Headers.Authorization?.ToString() == "Bearer private-signing-token", "signing token stays in HTTP header");
                var payload = JsonNode.Parse(await request.Content!.ReadAsStringAsync())!.AsObject();
                Assert(payload.Count == 3 && payload.Text("cmd") == "wtlogin.login" && payload.Number("seq") == 7
                    && payload.Text("src") == "00ABFF", "SDK-compatible signing request");
                return Response(HttpStatusCode.OK, SignedResponse);
            })))
            {
                Assert(signer.IsWhiteListCommand("wtlogin.login") && signer.IsWhiteListCommand("wtlogin.trans_emp")
                    && !signer.IsWhiteListCommand("not-a-signed-command"), "pinned SDK signing command set");
                var signed = signer.GetSecSign(12345, "wtlogin.login", 7, new byte[] { 0, 171, 255 }).GetAwaiter().GetResult();
                Assert(signed is not null && Convert.ToHexString(signed.SecSign!) == "AABB" && Convert.ToHexString(signed.SecToken!) == "CC"
                    && signed.SecExtra!.Length == 0 && calls == 1, "valid signing response reaches SDK");
            }

            foreach ((HttpStatusCode status, string body) in new[] {
                (HttpStatusCode.NotFound, "private response with token"), (HttpStatusCode.ServiceUnavailable, "private upstream error"),
                (HttpStatusCode.Redirect, ""), (HttpStatusCode.OK, "not-json"), (HttpStatusCode.OK, "{}"),
                (HttpStatusCode.OK, "[]"), (HttpStatusCode.OK, "{\"value\":[]}"),
                (HttpStatusCode.OK, "{\"value\":{\"sign\":\"\",\"token\":\"\",\"extra\":\"\"}}"),
                (HttpStatusCode.OK, "{\"value\":{\"sign\":\"AA\",\"token\":\"0\",\"extra\":\"\"}}"),
                (HttpStatusCode.OK, "{\"code\":1,\"value\":{\"sign\":\"AA\",\"token\":\"\",\"extra\":\"\"}}"),
                (HttpStatusCode.OK, new string('x', 65537)),
            })
            {
                int requests = 0, failures = 0;
                using var signer = new QqSignProvider(options, error => {
                    failures++; Assert(error.HttpStatus == (int)status, "signer preserves HTTP status");
                }, new SignHandler((_, _) => { requests++; return Task.FromResult(Response(status, body)); }));
                try { signer.GetSecSign(12345, "wtlogin.login", 1, new byte[] { 1 }).GetAwaiter().GetResult(); throw new Exception("Expected signing rejection"); }
                catch (QqSigningException error)
                {
                    Assert(requests == 1 && failures == 1, "invalid signing response is never retried or returned as unsigned");
                    Assert(error.InnerException is null && !error.ToString().Contains("private-") && !error.ToString().Contains("127.0.0.1"), "signing errors are sanitized");
                }
            }

            int timeoutFailures = 0;
            var shortBudget = (JsonObject)options.DeepClone(); shortBudget["signServerTimeoutMs"] = 1000;
            using (var signer = new QqSignProvider(shortBudget, error => {
                timeoutFailures++; Assert(error.HttpStatus is null, "signer timeout does not fabricate HTTP status");
            }, new SignHandler(async (_, token) => { await Task.Delay(Timeout.Infinite, token); return Response(HttpStatusCode.OK, SignedResponse); })))
            {
                var watch = System.Diagnostics.Stopwatch.StartNew();
                try { signer.GetSecSign(12345, "wtlogin.login", 1, new byte[] { 1 }).GetAwaiter().GetResult(); throw new Exception("Expected signing timeout"); }
                catch (QqSigningException) { Assert(timeoutFailures == 1 && watch.Elapsed < TimeSpan.FromSeconds(5), "signing request has bounded timeout"); }
            }

            foreach (string url in new[] { "file:///private", "https://user:secret@example.invalid/sign", "https://example.invalid/#secret" })
                Throws(() => new QqSignProvider(new JsonObject { ["signServerUrl"] = url }, _ => { }), "unsafe signing URL");
            Throws(() => new QqSignProvider(new JsonObject { ["signServerTokenEnv"] = variable }, _ => { }), "signing token needs explicit endpoint");
            Throws(() => new QqSignProvider(new JsonObject { ["signServerUrl"] = "http://127.0.0.1/sign", ["signServerTokenEnv"] = variable,
                ["sessionKeyEnv"] = variable }, _ => { }), "session key is never a signing token");
            TestLagrangeV2Signing(options);

            var history = new LoginDiagnostics(_ => { }); history.Begin();
            history.Record("signing_error", "signer", 404, nameof(QqSigningException));
            history.QrStatus(Lagrange.Core.Events.EventArgs.BotQrCodeQueryEvent.TransEmpState.CodeExpired);
            history.Finish(false);
            Assert(history.Snapshot()!["lastFailure"]!.AsObject().Text("stage") == "signing_error"
                && history.Snapshot()!["lastFailure"]!["code"]!.GetValue<int>() == 404, "signing failure survives later expiry");
            TestSigningRedirect();
        }
        finally { Environment.SetEnvironmentVariable(variable, previous); }
    }

    private static void TestLagrangeV2Signing(JsonObject legacyOptions)
    {
        var options = (JsonObject)legacyOptions.DeepClone();
        options["signServerProtocol"] = "lagrange-v2";
        options["signServerUrl"] = "https://example.invalid/api/sign/sec-sign";
        options["selfId"] = 12345;
        var keystore = BotKeystore.CreateEmpty();
        int requests = 0, failures = 0;
        string body = "{\"code\":0,\"value\":{\"sec_sign\":\"aabb\",\"sec_token\":\"cc\",\"sec_extra\":\"\"}}";
        using var signer = new QqSignProvider(options, _ => failures++, new SignHandler(async (request, _) => {
            requests++;
            Assert(request.RequestUri!.AbsolutePath == "/api/sign/sec-sign"
                && request.Headers.Authorization?.ToString() == "Bearer private-signing-token", "V2 endpoint and authorization");
            var payload = JsonNode.Parse(await request.Content!.ReadAsStringAsync())!.AsObject();
            Assert(payload.Count == 6 && payload.Text("command") == "wtlogin.trans_emp" && payload.Number("seq") == 7
                && payload.Number("uin") == 12345 && payload.Text("body") == "00abff"
                && payload.Text("guid") == Convert.ToHexStringLower(keystore.Guid)
                && payload.Text("qua") == "V1_LNX_NQ_3.2.26_46494_GW_B", "V2 uses SDK device and profile with configured QR identity");
            return Response(HttpStatusCode.OK, body);
        }), keystore);
        byte[] packet = [0, 171, 255];
        var value = signer.GetSecSign(0, "wtlogin.trans_emp", 7, packet).GetAwaiter().GetResult();
        Assert(value?.SecSign is [0xAA, 0xBB] && value.SecToken is [0xCC] && value.SecExtra is [], "V2 signature reaches SDK");
        try { signer.GetSecSign(65432, "wtlogin.trans_emp", 7, packet).GetAwaiter().GetResult(); throw new Exception("Expected wrong-account rejection"); }
        catch (QqSigningException error) { Assert(error.HttpStatus is null && requests == 1 && failures == 1, "wrong account sends no signer request"); }
        foreach (string malformed in new[] { SignedResponse, body.Replace("\"code\":0,", ""), body.Replace("aabb", "not-hex") })
        {
            string before = body;
            body = malformed;
            try { signer.GetSecSign(12345, "wtlogin.trans_emp", 7, packet).GetAwaiter().GetResult(); throw new Exception("Expected V2 response rejection"); }
            catch (QqSigningException error) { Assert(error.HttpStatus == 200, "malformed V2 response rejects before QQ send"); }
            finally { body = before; }
        }
        Assert(requests == 4 && failures == 4, "V2 requests are never automatically retried");
        options.Remove("signServerTokenEnv");
        Throws(() => new QqSignProvider(options, _ => { }, keystore: keystore), "V2 needs its bound token");
    }

    private static void TestSigningRedirect()
    {
        // Exercise the real HTTP transport: credentials and packet bodies must not
        // follow redirects, even to another path on the same loopback listener.
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        int port = ((IPEndPoint)listener.LocalEndpoint).Port;
        using var budget = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        var server = Task.Run(async () => {
            using var connection = await listener.AcceptTcpClientAsync(budget.Token);
            using var stream = connection.GetStream();
            using var reader = new StreamReader(stream, Encoding.ASCII, false, 1024, leaveOpen: true);
            int length = 0;
            string? header;
            while (!string.IsNullOrEmpty(header = await reader.ReadLineAsync(budget.Token)))
                if (header.StartsWith("Content-Length:", StringComparison.OrdinalIgnoreCase)) length = int.Parse(header[15..].Trim());
            if (length > 4096) throw new Exception("Unexpected self-test request length");
            char[] body = new char[length];
            await reader.ReadBlockAsync(body, budget.Token);
            byte[] response = Encoding.ASCII.GetBytes($"HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{port}/unexpected\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
            await stream.WriteAsync(response, budget.Token);
        }, budget.Token);
        try
        {
            using var signer = new QqSignProvider(new JsonObject { ["signServerUrl"] = $"http://127.0.0.1:{port}/sign", ["signServerTimeoutMs"] = 1000 }, _ => { });
            try { signer.GetSecSign(12345, "wtlogin.login", 1, new byte[] { 1 }).GetAwaiter().GetResult(); throw new Exception("Expected redirect rejection"); }
            catch (QqSigningException error) { Assert(error.HttpStatus == 302 && !listener.Pending(), "real signing transport refuses redirects"); }
            server.GetAwaiter().GetResult();
        }
        finally { budget.Cancel(); listener.Stop(); }
    }

    private static HttpResponseMessage Response(HttpStatusCode status, string body) => new(status) {
        Content = new StringContent(body, Encoding.UTF8, "application/json"),
    };

    private sealed class SignHandler(Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> send) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) => send(request, cancellationToken);
    }
}
