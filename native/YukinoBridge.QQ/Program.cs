using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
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
    while (await ReadLineBounded(Console.In, 2 * 1024 * 1024) is { } line)
    {
        if (string.IsNullOrWhiteSpace(line)) continue;
        JsonObject request;
        try { request = JsonNode.Parse(line)?.AsObject() ?? throw new JsonException(); }
        catch (Exception error) when (error is JsonException or InvalidOperationException)
        { Emit(new { type = "fatal", message = "Malformed IPC frame" }); break; }
        string? id = request["id"]?.GetValue<string>();
        if (id is null || id.Length > 100) { Emit(new { type = "fatal", message = "Missing IPC id" }); break; }
        await concurrency.WaitAsync();
        async Task Handle()
        {
            try
            {
                object? result = await bridge.Handle(request);
                Emit(new { type = "response", id, response = new { status = "ok", retcode = 0, data = result } });
            }
            catch (BridgeException error)
            { Emit(new { type = "response", id, response = new { status = "failed", retcode = error.Code, data = (object?)null, message = error.Message } }); }
            catch (Exception error)
            {
                // SDK exceptions can include tokens, packet bodies and signed URLs.
                Console.Error.WriteLine($"QQ operation failed ({error.GetType().Name})");
                Emit(new { type = "response", id, response = new { status = "failed", retcode = 1500, data = (object?)null, message = "QQ protocol operation failed" } });
            }
            finally { concurrency.Release(); }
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

static async Task<string?> ReadLineBounded(TextReader reader, int limit)
{
    var builder = new StringBuilder();
    char[] character = new char[1];
    while (await reader.ReadAsync(character.AsMemory()) != 0)
    {
        if (character[0] == '\n') return builder.ToString().TrimEnd('\r');
        if (builder.Length == limit) throw new InvalidDataException("IPC frame too large");
        builder.Append(character[0]);
    }
    return builder.Length == 0 ? null : throw new InvalidDataException("Truncated IPC frame");
}
