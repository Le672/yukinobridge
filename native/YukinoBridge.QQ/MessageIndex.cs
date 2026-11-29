using System.Text.Json.Nodes;
using Lagrange.Core.Message;
using Lagrange.Core.Common.Entity;
using Microsoft.Data.Sqlite;

namespace YukinoBridge.QQ;

internal sealed record MessageReference(int Id, long Peer, bool Group, ulong Sequence, long Sender, long Time);

internal sealed class MessageIndex : IDisposable
{
    private readonly SqliteConnection database;
    private readonly object gate = new();
    private readonly Dictionary<int, BotMessage> cache = [];
    private readonly Queue<int> cached = [];

    public MessageIndex(string directory)
    {
        database = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = Path.Combine(directory, "messages.sqlite"), Pooling = false }.ToString());
        database.Open();
        using var command = database.CreateCommand();
        command.CommandText = """
            PRAGMA journal_mode=WAL;
            CREATE TABLE IF NOT EXISTS messages (
              id INTEGER PRIMARY KEY AUTOINCREMENT CHECK(id <= 2147483647),
              peer INTEGER NOT NULL, is_group INTEGER NOT NULL, sequence TEXT NOT NULL,
              sender INTEGER NOT NULL DEFAULT 0, time INTEGER NOT NULL DEFAULT 0, sender_key INTEGER NOT NULL,
              UNIQUE(peer, is_group, sequence, sender_key));
             CREATE TABLE IF NOT EXISTS friend_requests (
              flag TEXT PRIMARY KEY, user_id INTEGER NOT NULL, uid TEXT NOT NULL, handled INTEGER NOT NULL DEFAULT 0,
               UNIQUE(user_id,uid));
             CREATE TABLE IF NOT EXISTS images (
               file TEXT PRIMARY KEY, message_id INTEGER NOT NULL, url TEXT NOT NULL,
               observed_at INTEGER NOT NULL);
             CREATE TABLE IF NOT EXISTS forwards (
               id TEXT PRIMARY KEY, peer INTEGER NOT NULL, is_group INTEGER NOT NULL, observed_at INTEGER NOT NULL);
             CREATE INDEX IF NOT EXISTS images_observed ON images(observed_at);
             CREATE INDEX IF NOT EXISTS forwards_observed ON forwards(observed_at);
            """;
        command.ExecuteNonQuery();
    }

    public int Remember(BotMessage message, long selfId)
    {
        bool group = message.Contact is BotGroupMember;
        long peer = message.Contact is BotGroupMember member ? member.Group.GroupUin
            : message.Contact.Uin == selfId ? message.Receiver.Uin : message.Contact.Uin;
        int id = Remember(peer, group, message.Sequence, message.Contact.Uin, message.Time);
        lock (gate)
        {
            if (!cache.ContainsKey(id)) cached.Enqueue(id);
            cache[id] = message;
            while (cached.Count > 2000) cache.Remove(cached.Dequeue());
        }
        return id;
    }

    public int Remember(long peer, bool group, ulong sequence, long sender = 0, long time = 0)
    {
        lock (gate)
        {
            using var command = database.CreateCommand();
            command.CommandText = """
                INSERT INTO messages(peer,is_group,sequence,sender,time,sender_key) VALUES($peer,$group,$sequence,$sender,$time,$senderKey)
                ON CONFLICT(peer,is_group,sequence,sender_key) DO UPDATE SET
                  sender=CASE WHEN excluded.sender=0 THEN messages.sender ELSE excluded.sender END,
                  time=CASE WHEN excluded.time=0 THEN messages.time ELSE excluded.time END
                RETURNING id;
                """;
            command.Parameters.AddWithValue("$peer", peer); command.Parameters.AddWithValue("$group", group ? 1 : 0);
            command.Parameters.AddWithValue("$sequence", sequence.ToString(System.Globalization.CultureInfo.InvariantCulture));
            command.Parameters.AddWithValue("$sender", sender); command.Parameters.AddWithValue("$time", time);
            command.Parameters.AddWithValue("$senderKey", group ? 0 : sender);
            return checked((int)(long)command.ExecuteScalar()!);
        }
    }

    public MessageReference Find(int id)
    {
        lock (gate)
        {
            using var command = database.CreateCommand();
            command.CommandText = "SELECT peer,is_group,sequence,sender,time FROM messages WHERE id=$id";
            command.Parameters.AddWithValue("$id", id);
            using var reader = command.ExecuteReader();
            if (!reader.Read()) throw new BridgeException(1404, "Unknown message_id for this account");
            return new MessageReference(id, reader.GetInt64(0), reader.GetInt32(1) == 1, ulong.Parse(reader.GetString(2)), reader.GetInt64(3), reader.GetInt64(4));
        }
    }

     public BotMessage? Cached(int id) { lock (gate) return cache.GetValueOrDefault(id); }
     public void RememberImage(string file, int messageId, string? url)
     {
         if (string.IsNullOrEmpty(file) || file.Length > 1024) return;
         lock (gate)
         {
             using var command = database.CreateCommand();
             command.CommandText = "INSERT INTO images(file,message_id,url,observed_at) VALUES($file,$id,$url,$now) ON CONFLICT(file) DO UPDATE SET message_id=excluded.message_id,url=excluded.url,observed_at=excluded.observed_at";
             command.Parameters.AddWithValue("$file", file); command.Parameters.AddWithValue("$id", messageId);
             command.Parameters.AddWithValue("$url", url ?? ""); command.Parameters.AddWithValue("$now", DateTimeOffset.UtcNow.ToUnixTimeSeconds()); command.ExecuteNonQuery();
             using var prune = database.CreateCommand();
             prune.CommandText = "DELETE FROM images WHERE observed_at < $before OR file IN (SELECT file FROM images ORDER BY observed_at DESC LIMIT -1 OFFSET 10000)";
             prune.Parameters.AddWithValue("$before", DateTimeOffset.UtcNow.ToUnixTimeSeconds() - 7 * 86400); prune.ExecuteNonQuery();
         }
     }
     public (int MessageId, string Url) FindImage(string file)
     {
         lock (gate)
         {
             using var command = database.CreateCommand();
             command.CommandText = "SELECT message_id,url FROM images WHERE file=$file AND observed_at >= $before";
             command.Parameters.AddWithValue("$file", file); command.Parameters.AddWithValue("$before", DateTimeOffset.UtcNow.ToUnixTimeSeconds() - 7 * 86400);
             using var reader = command.ExecuteReader();
             if (!reader.Read()) throw new BridgeException(1404, "Unknown or expired image identifier for this account");
             return (reader.GetInt32(0), reader.GetString(1));
         }
     }
     public void RememberForward(string? id, long peer, bool group)
     {
         if (string.IsNullOrEmpty(id) || id.Length > 1024) return;
         lock (gate)
         {
             using var command = database.CreateCommand();
             command.CommandText = "INSERT INTO forwards(id,peer,is_group,observed_at) VALUES($id,$peer,$group,$now) ON CONFLICT(id) DO UPDATE SET peer=excluded.peer,is_group=excluded.is_group,observed_at=excluded.observed_at";
             command.Parameters.AddWithValue("$id", id); command.Parameters.AddWithValue("$peer", peer);
             command.Parameters.AddWithValue("$group", group ? 1 : 0); command.Parameters.AddWithValue("$now", DateTimeOffset.UtcNow.ToUnixTimeSeconds()); command.ExecuteNonQuery();
             using var prune = database.CreateCommand();
             prune.CommandText = "DELETE FROM forwards WHERE observed_at < $before OR id IN (SELECT id FROM forwards ORDER BY observed_at DESC LIMIT -1 OFFSET 10000)";
             prune.Parameters.AddWithValue("$before", DateTimeOffset.UtcNow.ToUnixTimeSeconds() - 7 * 86400); prune.ExecuteNonQuery();
         }
     }
     public (long Peer, bool Group)? FindForward(string id)
     {
         lock (gate)
         {
             using var command = database.CreateCommand();
             command.CommandText = "SELECT peer,is_group FROM forwards WHERE id=$id AND observed_at >= $before";
             command.Parameters.AddWithValue("$id", id); command.Parameters.AddWithValue("$before", DateTimeOffset.UtcNow.ToUnixTimeSeconds() - 7 * 86400);
             using var reader = command.ExecuteReader();
             return reader.Read() ? (reader.GetInt64(0), reader.GetInt32(1) == 1) : null;
         }
     }
    public string RememberFriendRequest(long user, string uid)
    {
        lock (gate)
        {
            using var command = database.CreateCommand();
            command.CommandText = "INSERT INTO friend_requests(flag,user_id,uid) VALUES($flag,$user,$uid) ON CONFLICT(user_id,uid) DO UPDATE SET flag=excluded.flag,handled=0 RETURNING flag";
            command.Parameters.AddWithValue("$flag", Guid.NewGuid().ToString("N")); command.Parameters.AddWithValue("$user", user); command.Parameters.AddWithValue("$uid", uid);
            return (string)command.ExecuteScalar()!;
        }
    }
    public string FriendRequest(string flag)
    {
        lock (gate)
        {
            using var command = database.CreateCommand(); command.CommandText = "SELECT uid FROM friend_requests WHERE flag=$flag AND handled=0";
            command.Parameters.AddWithValue("$flag", flag);
            return command.ExecuteScalar() as string ?? throw new BridgeException(1404, "Friend request flag is unknown, handled, or belongs to another account");
        }
    }
    public void CompleteFriendRequest(string flag)
    {
        lock (gate)
        {
            using var command = database.CreateCommand(); command.CommandText = "UPDATE friend_requests SET handled=1 WHERE flag=$flag";
            command.Parameters.AddWithValue("$flag", flag); command.ExecuteNonQuery();
        }
    }
    public void Dispose() { lock (gate) database.Dispose(); }
}
