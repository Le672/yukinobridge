using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Diagnostics;
using YukinoBridge.QQ;

Console.InputEncoding = new UTF8Encoding(false);
Console.OutputEncoding = new UTF8Encoding(false);
var output = Console.Out;
// Protocol dependencies must never write human-readable output into the IPC channel.
Console.SetOut(Console.Error);
var outputLock = new object();
void Emit(object frame)
{
    string json = JsonSerializer.Serialize(frame);
    if (Encoding.UTF8.GetByteCount(json) > 2 * 1024 * 1024) throw new BridgeException(1413, "IPC response exceeds UTF-8 frame limit", false, "response");
    lock (outputLock) { output.WriteLine(json); output.Flush(); }
}

if (args.Contains("--self-test"))
{
    try { SelfTest.Run(); Emit(new { type = "self-test", ok = true }); }
    catch (Exception error) { Console.Error.WriteLine(error); Environment.ExitCode = 1; }
    return;
}

using var bridge = new QqBridge(Emit);
using var concurrency = new SemaphoreSlim(16);
var pending = new HashSet<Task>();
var pendingLock = new object();
try
{
    await foreach (string line in ReadFrames(Console.OpenStandardInput(), 2 * 1024 * 1024))
    {
        if (string.IsNullOrWhiteSpace(line)) continue;
        JsonObject request;
        try { request = JsonNode.Parse(line)?.AsObject() ?? throw new JsonException(); }
        catch (Exception error) when (error is JsonException or InvalidOperationException)
        { Emit(new { type = "fatal", message = "Malformed IPC frame" }); break; }
        string? id = request["id"]?.GetValue<string>();
        if (id is null || id.Length > 100) { Emit(new { type = "fatal", message = "Missing IPC id" }); break; }
        long timeoutMs = request.Number("timeoutMs", 15000, 1, 300000);
        long deadline = Math.Min(request.Number("deadlineUnixMs", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + timeoutMs), DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + timeoutMs);
        long Remaining() => deadline - DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        void ExpiredBeforeDispatch() => Emit(new { type = "response", id, response = new { status = "failed", retcode = 1504, data = (object?)null,
            message = "Native queue deadline expired before submission", execution = "rejected", phase = "queue", retryable = false } });
        long remaining = Remaining();
        if (remaining <= 0 || !await concurrency.WaitAsync(TimeSpan.FromMilliseconds(remaining))) { ExpiredBeforeDispatch(); continue; }
        async Task Handle()
        {
            try
            {
                long budget = Remaining();
                if (budget <= 0) { ExpiredBeforeDispatch(); return; }
                var operation = bridge.Handle(request);
                // A deadline does not cancel a submitted SDK write. Its native gate remains held.
                _ = operation.ContinueWith(task => { _ = task.Exception; }, TaskContinuationOptions.OnlyOnFaulted);
                object? result = await operation.WaitAsync(TimeSpan.FromMilliseconds(budget));
                var measured = result as ActionResult;
                Emit(new { type = "response", id, response = new { status = "ok", retcode = 0, data = measured is null ? result : measured.Data, execution = "succeeded",
                    timings = measured is null ? null : new { mediaPreparationMs = measured.MediaPreparationMs, sdkMs = measured.SdkMs } } });
            }
            catch (BridgeException error)
            { Emit(new { type = "response", id, response = new { status = "failed", retcode = error.Code, data = (object?)null, message = error.Message,
                execution = error.Rejected ? "rejected" : "unknown", phase = error.Phase, reason = error.Reason,
                retryable = error.Rejected && error.RetryAfterMs is not null, retry_after_ms = error.RetryAfterMs } }); }
            catch (TimeoutException)
            { Emit(new { type = "response", id, response = new { status = "failed", retcode = 1504, data = (object?)null,
                message = "Native action deadline exceeded; submitted result is unknown", execution = "unknown", phase = "submit", retryable = false } }); }
            catch (Exception error)
            {
                // SDK exceptions can include tokens, packet bodies and signed URLs.
                Console.Error.WriteLine($"QQ operation failed ({error.GetType().Name})");
                Emit(new { type = "response", id, response = new { status = "failed", retcode = 1500, data = (object?)null, message = "QQ protocol operation failed",
                    execution = "unknown", phase = "submit", retryable = false } });
            }
            finally
            {
                using var process = Process.GetCurrentProcess();
                Emit(new { type = "metrics", metrics = new { memoryBytes = process.WorkingSet64, cpuMs = process.TotalProcessorTime.TotalMilliseconds,
                    managedHeapBytes = GC.GetTotalMemory(false) } });
                concurrency.Release();
            }
        }
        var task = Handle();
        lock (pendingLock) pending.Add(task);
        _ = task.ContinueWith(completed => { lock (pendingLock) pending.Remove(completed); }, TaskScheduler.Default);
    }
}
catch (Exception error) when (error is IOException or InvalidDataException)
{ Console.Error.WriteLine($"IPC stopped ({error.GetType().Name})"); Environment.ExitCode = 1; }
finally
{
    bridge.CancelLogin();
    Task[] tasks; lock (pendingLock) tasks = [..pending];
    try { await Task.WhenAll(tasks).WaitAsync(TimeSpan.FromSeconds(3)); }
    catch (TimeoutException) { Environment.ExitCode = 1; }
}

static async IAsyncEnumerable<string> ReadFrames(Stream input, int limit)
{
    using var frame = new MemoryStream();
    var utf8 = new UTF8Encoding(false, true);
    byte[] buffer = new byte[16384];
    int count;
    while ((count = await input.ReadAsync(buffer)) != 0)
    {
        int start = 0;
        for (int i = 0; i < count; i++)
        {
            if (buffer[i] != 10) continue;
            if (frame.Length + i - start > limit) throw new InvalidDataException("IPC frame too large");
            frame.Write(buffer, start, i - start);
            yield return utf8.GetString(frame.GetBuffer(), 0, checked((int)frame.Length)).TrimEnd('\r');
            frame.SetLength(0); start = i + 1;
        }
        if (frame.Length + count - start > limit) throw new InvalidDataException("IPC frame too large");
        frame.Write(buffer, start, count - start);
    }
    if (frame.Length != 0) throw new InvalidDataException("Truncated IPC frame");
}
