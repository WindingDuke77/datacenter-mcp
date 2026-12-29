using System;
using System.Collections.Generic;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using DataCenterMcpBridge;

// Raw sockets on purpose: the checks are about exact Host, Origin and Authorization headers.
var server = new BridgeServer((path, query) => path switch
{
    "/echo" => new Dictionary<string, object> { ["path"] = path, ["query"] = query },
    "/boom" => throw new InvalidOperationException("kaput"),
    _ => throw new HttpError(404, "Unknown path"),
});
int failures = 0;

(int status, string body) Send(string raw)
{
    using var client = new TcpClient("127.0.0.1", server.Port);
    var stream = client.GetStream();
    byte[] bytes = Encoding.ASCII.GetBytes(raw);
    try { stream.Write(bytes, 0, bytes.Length); } catch { /* server may answer and close before a large request is fully sent */ }
    var response = new StringBuilder();
    var buffer = new byte[4096];
    try { for (int read; (read = stream.Read(buffer, 0, buffer.Length)) > 0;) response.Append(Encoding.UTF8.GetString(buffer, 0, read)); } catch { /* reset after a full answer */ }
    string text = response.ToString();
    if (text.Length < 12) return (0, ""); // connection reset before an answer
    int split = text.IndexOf("\r\n\r\n", StringComparison.Ordinal);
    return (int.Parse(text.Substring(9, 3)), split < 0 ? "" : text.Substring(split + 4));
}

string Request(string method = "GET", string target = "/echo", string host = null, string token = null, string extra = "")
{
    host ??= $"127.0.0.1:{server.Port}";
    string auth = token == "" ? "" : $"Authorization: Bearer {token ?? server.Token}\r\n";
    return $"{method} {target} HTTP/1.1\r\nHost: {host}\r\n{auth}{extra}\r\n";
}

void Check(string name, int expected, string raw, Func<string, bool> bodyOk = null, bool resetIsFine = false)
{
    var (status, body) = Send(raw);
    bool ok = (status == expected || (resetIsFine && status == 0)) && (bodyOk == null || bodyOk(body));
    if (!ok) failures++;
    Console.WriteLine($"{(ok ? "ok  " : "FAIL")} {name}: {status}{(ok ? "" : $" (expected {expected}) {body}")}");
}

Check("valid request", 200, Request());
Check("localhost host", 200, Request(host: $"localhost:{server.Port}"));
Check("query is decoded", 200, Request(target: "/echo?name=a%20b&x=1+2&flag"), body =>
{
    var query = JsonDocument.Parse(body).RootElement.GetProperty("query");
    return query.GetProperty("name").GetString() == "a b" && query.GetProperty("x").GetString() == "1 2" && query.GetProperty("flag").GetString() == "";
});
Check("no token", 401, Request(token: ""));
Check("wrong token", 401, Request(token: new string('0', 48)));
Check("token prefix only", 401, Request(token: server.Token.Substring(0, 47)));
Check("browser Origin, even with the token", 403, Request(extra: "Origin: https://example.com\r\n"));
Check("foreign Host (DNS rebinding), even with the token", 403, Request(host: $"example.com:{server.Port}"));
Check("wrong port in Host", 403, Request(host: "127.0.0.1:1"));
Check("POST", 405, Request(method: "POST"));
Check("unknown path", 404, Request(target: "/nope"));
Check("handler crash is reported, not fatal", 500, Request(target: "/boom"), body => body.Contains("InvalidOperationException"));
// The server stops reading at 8 KB and closes; the unread rest can reset the connection before the 400 is seen.
Check("oversized header block is refused", 400, Request(extra: "X: " + new string('a', 9000) + "\r\n"), resetIsFine: true);
Check("request that never finishes", 408, "GET /echo HTTP/1.1\r\nHost: x\r\n");
Check("garbage", 400, "\r\n\r\n");
Check("still serving afterwards", 200, Request());

server.Stop();
Console.WriteLine(failures == 0 ? "ALL PASSED" : $"{failures} FAILED");
return failures == 0 ? 0 : 1;
