namespace YukinoBridge.QQ;

internal sealed class MediaSource(string[] roots, int maxBytes, string[]? allowedOrigins = null, long maxActionBytes = 256 * 1024 * 1024) : IDisposable
{
     private readonly HttpClient client = new(new HttpClientHandler { AllowAutoRedirect = false }) { Timeout = TimeSpan.FromSeconds(60) };

     public Stream Track(Stream stream, List<IDisposable> resources)
     {
         if (resources.OfType<Stream>().Sum(item => item.Length) + stream.Length > maxActionBytes)
         { stream.Dispose(); throw new BridgeException(1413, "Action media size budget exceeded", true, "prepare", "media_budget"); }
         resources.Add(stream); return stream;
     }

    public async Task<Stream> Read(string file)
    {
        try { return await ReadSource(file); }
        catch (BridgeException) { throw; }
        catch (FileNotFoundException) { throw new BridgeException(1404, "Media file is missing", true, "prepare", "media_missing"); }
        catch (DirectoryNotFoundException) { throw new BridgeException(1404, "Media directory is missing", true, "prepare", "media_missing"); }
        catch (UnauthorizedAccessException) { throw new BridgeException(1403, "Media file is unreadable", true, "prepare", "media_unreadable"); }
        catch (Exception error) when (error is IOException or HttpRequestException or OperationCanceledException)
        { throw new BridgeException(1502, "Media preparation failed before SDK submission", true, "prepare", "media_unavailable"); }
    }

    private async Task<Stream> ReadSource(string file)
    {
        if (file.StartsWith("base64://", StringComparison.Ordinal))
        {
            if ((long)(file.Length - 9) * 3 / 4 > maxBytes + 2) throw new BridgeException(1413, "Media exceeds configured size limit");
            byte[] bytes;
            try { bytes = Convert.FromBase64String(file[9..]); }
            catch (FormatException) { throw new BridgeException(1400, "Invalid base64 media"); }
            if (bytes.Length > maxBytes) throw new BridgeException(1413, "Media exceeds configured size limit");
            return new MemoryStream(bytes);
        }
        if (Uri.TryCreate(file, UriKind.Absolute, out var url) && url.Scheme is "http" or "https")
        {
            for (int redirects = 0; redirects <= 5; redirects++)
            {
                 if (url.Scheme is not ("http" or "https") || !string.IsNullOrEmpty(url.UserInfo)) throw new BridgeException(1400, "Invalid media URL");
                 if (allowedOrigins is not null && !allowedOrigins.Any(origin => new Uri(origin).GetLeftPart(UriPartial.Authority).Equals(url.GetLeftPart(UriPartial.Authority), StringComparison.OrdinalIgnoreCase)))
                     throw new BridgeException(1403, "Media URL origin is not allowed", true, "prepare", "media_origin");
                using var response = await client.GetAsync(url, HttpCompletionOption.ResponseHeadersRead);
                if ((int)response.StatusCode is >= 300 and < 400 && response.Headers.Location is { } location)
                { url = new Uri(url, location); continue; }
                if (!response.IsSuccessStatusCode) throw new BridgeException(1502, "Media download failed", true, "prepare", "media_download");
                if (response.Content.Headers.ContentLength > maxBytes) throw new BridgeException(1413, "Media exceeds configured size limit");
                await using var stream = await response.Content.ReadAsStreamAsync();
                return await CopyBounded(stream);
            }
            throw new BridgeException(1502, "Too many media redirects", true, "prepare", "media_redirects");
        }
        string path = Uri.TryCreate(file, UriKind.Absolute, out var local) && local.IsFile ? local.LocalPath : file;
        path = Canonical(path);
        var comparison = OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;
        if (!roots.Any(root => path.StartsWith(Canonical(root).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar, comparison)))
            throw new BridgeException(1403, "Local media file must be inside a configured mediaRoots directory");
        var input = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
        if (input.Length > maxBytes) { input.Dispose(); throw new BridgeException(1413, "Media exceeds configured size limit"); }
        return input;
    }

    private async Task<MemoryStream> CopyBounded(Stream input)
    {
        var output = new MemoryStream();
        try
        {
            byte[] buffer = new byte[65536];
            int count;
            while ((count = await input.ReadAsync(buffer)) > 0)
            {
                if (output.Length + count > maxBytes) throw new BridgeException(1413, "Media exceeds configured size limit");
                await output.WriteAsync(buffer.AsMemory(0, count));
            }
            output.Position = 0; return output;
        }
        catch { output.Dispose(); throw; }
    }

    private static string Canonical(string path)
    {
        string full = Path.GetFullPath(path);
        string current = Path.GetPathRoot(full)!;
        foreach (string component in full[current.Length..].Split(Path.DirectorySeparatorChar, StringSplitOptions.RemoveEmptyEntries))
        {
            current = Path.Combine(current, component);
            FileSystemInfo entry = Directory.Exists(current) ? new DirectoryInfo(current) : new FileInfo(current);
            if (entry.LinkTarget is not null) current = entry.ResolveLinkTarget(true)?.FullName ?? throw new BridgeException(1400, "Broken media symlink");
        }
        return current;
    }

    public void Dispose() => client.Dispose();
}
