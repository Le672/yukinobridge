using System.Security.Cryptography;
using System.Text.Json;
using Lagrange.Core.Common;

namespace YukinoBridge.QQ;

internal sealed class SessionVault : IDisposable
{
    private readonly string path;
    private readonly byte[] key;
    private readonly long selfId;
    private readonly SemaphoreSlim gate = new(1);
    private readonly FileStream lease;

    public SessionVault(string directory, string keyVariable, long selfId)
    {
        string encoded = Environment.GetEnvironmentVariable(keyVariable) ?? throw new BridgeException(1400, $"Missing session key environment variable: {keyVariable}");
        try { key = Convert.FromBase64String(encoded); }
        catch (FormatException) { throw new BridgeException(1400, "Session key must be a base64-encoded 32-byte key"); }
        if (key.Length != 32) throw new BridgeException(1400, "Session key must contain exactly 32 bytes");
        this.selfId = selfId;
        Directory.CreateDirectory(directory);
        if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(directory, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        path = Path.Combine(directory, "session.enc");
        try { lease = new FileStream(Path.Combine(directory, "session.lock"), FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None); }
        catch (IOException) { throw new BridgeException(1409, "Account data directory is already in use"); }
    }

    public BotKeystore Load()
    {
        if (!File.Exists(path)) return BotKeystore.CreateEmpty();
        byte[] file = File.ReadAllBytes(path);
        if (file.Length < 32 || !file.AsSpan(0, 4).SequenceEqual("SBQ1"u8)) throw new BridgeException(1400, "Invalid encrypted session file");
        byte[] plaintext = new byte[file.Length - 32];
        try
        {
            using var aes = new AesGcm(key, 16);
            aes.Decrypt(file.AsSpan(4, 12), file.AsSpan(32), file.AsSpan(16, 16), plaintext, BitConverter.GetBytes(selfId));
            var keystore = JsonSerializer.Deserialize<BotKeystore>(plaintext) ?? throw new BridgeException(1400, "Invalid session contents");
            if (keystore.Uin != 0 && keystore.Uin != selfId) throw new BridgeException(1400, "Session belongs to another account");
            return keystore;
        }
        catch (CryptographicException) { throw new BridgeException(1400, "Session decryption failed: key or account does not match"); }
        finally { CryptographicOperations.ZeroMemory(plaintext); }
    }

    public async Task Save(BotKeystore keystore)
    {
        if (keystore.Uin != selfId) throw new BridgeException(1400, "Refusing to persist another account's session");
        await gate.WaitAsync();
        byte[] plaintext = JsonSerializer.SerializeToUtf8Bytes(keystore);
        string temporary = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            byte[] output = new byte[32 + plaintext.Length];
            "SBQ1"u8.CopyTo(output);
            RandomNumberGenerator.Fill(output.AsSpan(4, 12));
            using var aes = new AesGcm(key, 16);
            aes.Encrypt(output.AsSpan(4, 12), plaintext, output.AsSpan(32), output.AsSpan(16, 16), BitConverter.GetBytes(selfId));
            await File.WriteAllBytesAsync(temporary, output);
            if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(temporary, UnixFileMode.UserRead | UnixFileMode.UserWrite);
            File.Move(temporary, path, true);
        }
        finally { CryptographicOperations.ZeroMemory(plaintext); if (File.Exists(temporary)) File.Delete(temporary); gate.Release(); }
    }

    public void Dispose() { lease.Dispose(); CryptographicOperations.ZeroMemory(key); gate.Dispose(); }
}
