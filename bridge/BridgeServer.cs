using System;
using System.Collections.Generic;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace DataCenterMcpBridge
{
    public sealed class HttpError : Exception
    {
        public readonly int Status;
        public HttpError(int status, string message) : base(message) { Status = status; }
    }

    public sealed class BridgeRequest
    {
        public string Method;
        public string Path;
        public Dictionary<string, string> Query;
        // The parsed JSON body of a POST; default (ValueKind.Undefined) for a GET.
        public JsonElement Body;
    }

    // The network side of the bridge, free of game types so it can be tested on its own.
    // Loopback only, random port, GET to read and POST with a JSON body to act, and every request
    // must carry the token. Which paths exist, and which of them may act, is the route's business.
    public sealed class BridgeServer
    {
        const int MaxHeadBytes = 8192;
        const int MaxBodyBytes = 65536;

        readonly TcpListener listener;
        readonly byte[] token;
        readonly Func<BridgeRequest, object> route;
        volatile bool running = true;

        public int Port { get; }
        public string Token => Encoding.ASCII.GetString(token);

        // `route` gets the request and returns an object to send as JSON, or throws HttpError.
        public BridgeServer(Func<BridgeRequest, object> route)
        {
            this.route = route;
            token = Encoding.ASCII.GetBytes(Convert.ToHexString(RandomNumberGenerator.GetBytes(24)));
            listener = new TcpListener(IPAddress.Loopback, 0);
            listener.Start();
            Port = ((IPEndPoint)listener.LocalEndpoint).Port;
            new Thread(AcceptLoop) { IsBackground = true, Name = "datacenter-mcp-bridge" }.Start();
        }

        public void Stop()
        {
            running = false;
            try { listener.Stop(); } catch { /* already closed */ }
        }

        void AcceptLoop()
        {
            while (running)
            {
                try
                {
                    var client = listener.AcceptTcpClient();
                    Task.Run(() => Serve(client));
                }
                catch { if (!running) return; }
            }
        }

        void Serve(TcpClient client)
        {
            using (client)
            {
                try
                {
                    client.ReceiveTimeout = 3000;
                    client.SendTimeout = 3000;
                    var stream = client.GetStream();
                    int status = 200;
                    object body;
                    try { body = Handle(stream); }
                    catch (HttpError e) { status = e.Status; body = new Dictionary<string, object> { ["error"] = e.Message }; }
                    catch (Exception e) { status = 500; body = new Dictionary<string, object> { ["error"] = e.GetType().Name + ": " + e.Message }; }

                    byte[] payload = JsonSerializer.SerializeToUtf8Bytes(body);
                    byte[] head = Encoding.ASCII.GetBytes(
                        $"HTTP/1.1 {status} X\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {payload.Length}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n");
                    stream.Write(head, 0, head.Length);
                    stream.Write(payload, 0, payload.Length);
                }
                catch { /* client went away */ }
            }
        }

        static int Read(NetworkStream stream, byte[] buffer, int offset, int count)
        {
            try { return stream.Read(buffer, offset, count); }
            catch (System.IO.IOException) { throw new HttpError(408, "Request did not arrive in time"); }
        }

        // Returns the header block; `rest` is whatever arrived after it (the start of a body).
        static string ReadHead(NetworkStream stream, out byte[] rest)
        {
            var buffer = new byte[MaxHeadBytes];
            int length = 0;
            while (length < buffer.Length)
            {
                int read = Read(stream, buffer, length, buffer.Length - length);
                if (read <= 0) break;
                length += read;
                string text = Encoding.ASCII.GetString(buffer, 0, length);
                int end = text.IndexOf("\r\n\r\n", StringComparison.Ordinal);
                if (end < 0) continue;
                rest = new byte[length - end - 4];
                Array.Copy(buffer, end + 4, rest, 0, rest.Length);
                return text.Substring(0, end);
            }
            throw new HttpError(400, "Bad request");
        }

        static JsonElement ReadBody(NetworkStream stream, Dictionary<string, string> headers, byte[] rest)
        {
            headers.TryGetValue("Content-Type", out string type);
            if (type == null || !type.StartsWith("application/json", StringComparison.OrdinalIgnoreCase)) throw new HttpError(415, "POST needs Content-Type: application/json");
            headers.TryGetValue("Content-Length", out string lengthText);
            if (!int.TryParse(lengthText, out int length) || length < 0) throw new HttpError(411, "POST needs Content-Length");
            if (length > MaxBodyBytes) throw new HttpError(413, "Body too large");
            var body = new byte[length];
            int have = Math.Min(rest.Length, length);
            Array.Copy(rest, body, have);
            while (have < length)
            {
                int read = Read(stream, body, have, length - have);
                if (read <= 0) throw new HttpError(400, "Body shorter than Content-Length");
                have += read;
            }
            try { using var document = JsonDocument.Parse(body); return document.RootElement.Clone(); }
            catch (JsonException) { throw new HttpError(400, "Body is not JSON"); }
        }

        object Handle(NetworkStream stream)
        {
            string head = ReadHead(stream, out byte[] rest);
            string[] lines = head.Split("\r\n");
            string[] request = lines[0].Split(' ');
            if (request.Length < 2) throw new HttpError(400, "Bad request");
            var headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            for (int i = 1; i < lines.Length; i++)
            {
                int colon = lines[i].IndexOf(':');
                if (colon > 0) headers[lines[i].Substring(0, colon).Trim()] = lines[i].Substring(colon + 1).Trim();
            }

            // Web pages can reach loopback ports. A browser sends Origin on such requests, and a DNS
            // rebinding attack arrives with a foreign Host; refuse both before looking at the token.
            if (headers.ContainsKey("Origin")) throw new HttpError(403, "Browser requests are not allowed");
            headers.TryGetValue("Host", out string host);
            if (host != $"127.0.0.1:{Port}" && host != $"localhost:{Port}") throw new HttpError(403, "Unexpected Host");
            headers.TryGetValue("Authorization", out string auth);
            byte[] given = Encoding.ASCII.GetBytes(auth != null && auth.StartsWith("Bearer ", StringComparison.Ordinal) ? auth.Substring(7) : "");
            if (!CryptographicOperations.FixedTimeEquals(given, token)) throw new HttpError(401, "Missing or wrong token");
            if (request[0] != "GET" && request[0] != "POST") throw new HttpError(405, "Only GET and POST are supported");
            // The body is read only after the token check, so a stranger cannot make the game parse anything.
            JsonElement json = request[0] == "POST" ? ReadBody(stream, headers, rest) : default;

            string target = request[1];
            int q = target.IndexOf('?');
            var query = new Dictionary<string, string>();
            if (q >= 0)
            {
                foreach (string pair in target.Substring(q + 1).Split('&', StringSplitOptions.RemoveEmptyEntries))
                {
                    int eq = pair.IndexOf('=');
                    string key = Uri.UnescapeDataString(eq < 0 ? pair : pair.Substring(0, eq));
                    query[key] = eq < 0 ? "" : Uri.UnescapeDataString(pair.Substring(eq + 1).Replace('+', ' '));
                }
            }
            return route(new BridgeRequest { Method = request[0], Path = q < 0 ? target : target.Substring(0, q), Query = query, Body = json });
        }
    }
}
