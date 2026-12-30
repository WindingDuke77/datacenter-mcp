using System;
using System.Collections.Generic;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using DataCenterMcpBridge;

// Raw sockets on purpose: the checks are about exact Host, Origin and Authorization headers.
var server = new BridgeServer(request => request.Path switch
{
    "/echo" when request.Method == "GET" => new Dictionary<string, object> { ["path"] = request.Path, ["query"] = request.Query },
    "/act" when request.Method == "POST" => new Dictionary<string, object> { ["name"] = request.Body.GetProperty("name").GetString() },
    "/echo" or "/act" => throw new HttpError(405, "Wrong method for this path"),
    "/boom" => throw new InvalidOperationException("kaput"),
    _ => throw new HttpError(404, "Unknown path"),
});
int failures = 0;

(int status, string body) Send(string raw)
{
    using var client = new TcpClient("127.0.0.1", server.Port);
    var stream = client.GetStream();
    byte[] bytes = Encoding.UTF8.GetBytes(raw);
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
string Post(string json, string type = "application/json", string token = null, string extra = "", int? length = null) =>
    Request(method: "POST", target: "/act", token: token, extra: $"Content-Type: {type}\r\nContent-Length: {length ?? Encoding.UTF8.GetByteCount(json)}\r\n{extra}") + json;

Check("POST to a read path", 405, Request(method: "POST", extra: "Content-Type: application/json\r\nContent-Length: 2\r\n") + "{}");
Check("GET to an act path", 405, Request(target: "/act"));
Check("POST with a JSON body", 200, Post("{\"name\":\"caf\u00e9\"}"), body => JsonDocument.Parse(body).RootElement.GetProperty("name").GetString() == "caf\u00e9");
Check("POST without the token", 401, Post("{\"name\":\"x\"}", token: ""));
Check("POST from a browser, even with the token", 403, Post("{\"name\":\"x\"}", extra: "Origin: https://example.com\r\n"));
// A web page can send text/plain across origins without a preflight; JSON it cannot.
Check("POST as text/plain", 415, Post("{\"name\":\"x\"}", type: "text/plain"));
Check("POST that is not JSON", 400, Post("name=x"));
Check("POST body over the limit", 413, Post("{}", length: 70000), resetIsFine: true);
Check("POST body shorter than it says", 408, Post("{", length: 50));
Check("PUT", 405, Request(method: "PUT"));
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
