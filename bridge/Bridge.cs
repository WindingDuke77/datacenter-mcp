using System;
using System.Collections;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Threading;
using Il2CppInterop.Runtime;
using Il2CppInterop.Runtime.InteropTypes.Arrays;
using MelonLoader;
using MelonLoader.Utils;
using UnityEngine;
using UnityEngine.SceneManagement;

[assembly: MelonInfo(typeof(DataCenterMcpBridge.Bridge), "Data Center MCP Bridge", "0.2.0", "datacenter-mcp")]
[assembly: MelonGame("Waseku", "Data Center")]

namespace DataCenterMcpBridge
{
    // A window into the running game for the datacenter-mcp server.
    // It listens on loopback only, on a random port, and every request must carry the
    // token written to UserData/datacenter-mcp-bridge.json. Reading is always on. Acting on the game
    // (Control.cs) is off until the player sets AllowControl in UserData/MelonPreferences.cfg.
    public partial class Bridge : MelonMod
    {
        const string InfoFileName = "datacenter-mcp-bridge.json";
        const string Version = "0.2.0";
        const string HowToAllowControl = "Control is off. Close the game, set AllowControl = true under [DataCenterMcpBridge] in UserData/MelonPreferences.cfg, and start the game again.";

        sealed class Job
        {
            public Func<object> Work;
            public object Result;
            public Exception Error;
            public readonly ManualResetEventSlim Done = new(false);
        }

        static readonly CultureInfo Invariant = CultureInfo.InvariantCulture;
        static readonly ConcurrentQueue<Job> Jobs = new();
        static long lastPumpTicks; // Stopwatch ticks of the last frame that ran jobs; 0 = never

        BridgeServer server;
        string infoPath;
        static bool allowControl;
        bool backgroundSet;

        public override void OnInitializeMelon()
        {
            allowControl = MelonPreferences.CreateCategory("DataCenterMcpBridge").CreateEntry("AllowControl", false,
                description: "Let the datacenter-mcp server act in the game: move the player, call the game's own methods, load and save. Off by default.").Value;
            server = new BridgeServer(Route);

            infoPath = Path.Combine(MelonEnvironment.UserDataDirectory, InfoFileName);
            File.WriteAllText(infoPath, JsonSerializer.Serialize(new Dictionary<string, object>
            {
                ["port"] = server.Port,
                ["token"] = server.Token,
                ["pid"] = Environment.ProcessId,
                ["version"] = Version,
                ["control"] = allowControl,
            }));
            LoggerInstance.Msg($"Listening on 127.0.0.1:{server.Port} ({(allowControl ? "control allowed" : "read-only")}, token in UserData/{InfoFileName})");
        }

        // Unity objects may only be touched from the game's main thread, so requests queue work for the next frame.
        public override void OnUpdate()
        {
            Interlocked.Exchange(ref lastPumpTicks, Stopwatch.GetTimestamp());
            // An agent drives the game while the window is behind others, so the game must not stop when it loses focus.
            if (allowControl && !backgroundSet) { Application.runInBackground = true; backgroundSet = true; }
            for (int i = 0; i < 4 && Jobs.TryDequeue(out var job); i++)
            {
                try { job.Result = job.Work(); }
                catch (Exception e) { job.Error = e; }
                job.Done.Set();
            }
        }

        public override void OnDeinitializeMelon()
        {
            server?.Stop();
            try { if (infoPath != null) File.Delete(infoPath); } catch { /* stale file is harmless: its port is dead */ }
        }

        static double PumpAgeSeconds()
        {
            long last = Interlocked.Read(ref lastPumpTicks);
            return last == 0 ? -1 : (Stopwatch.GetTimestamp() - last) / (double)Stopwatch.Frequency;
        }

        static object OnMainThread(Func<object> work)
        {
            var job = new Job { Work = work };
            Jobs.Enqueue(job);
            if (!job.Done.Wait(5000))
                throw new HttpError(503, "The game did not run the request within 5 seconds. It may be loading, or frame updates are not reaching this mod.");
            if (job.Error != null) throw job.Error;
            return job.Result;
        }

        // Reading is GET. Acting is POST with a JSON object, and only when the player has allowed control.
        object Route(BridgeRequest request)
        {
            bool acts = request.Path == "/call" || request.Path == "/set" || request.Path == "/player";
            if (request.Method != (acts ? "POST" : "GET")) throw new HttpError(405, acts ? "Use POST with a JSON body" : "Use GET");
            if (acts && !allowControl) throw new HttpError(403, HowToAllowControl);
            if (acts && request.Body.ValueKind != JsonValueKind.Object) throw new HttpError(400, "The body must be a JSON object");
            var query = request.Query;
            switch (request.Path)
            {
                case "/status": return Status();
                case "/find": return OnMainThread(() => Find(query));
                case "/object": return OnMainThread(() => Inspect(query));
                case "/screenshot": return Screenshot(query);
                case "/call": return OnMainThread(() => Call(request.Body));
                case "/set": return OnMainThread(() => SetField(request.Body));
                case "/player": return OnMainThread(() => MovePlayer(request.Body));
                default: throw new HttpError(404, "Unknown path. Read with /status, /find, /object, /screenshot; act with /call, /set, /player");
            }
        }

        // ── Endpoints ──

        object Status()
        {
            double age = PumpAgeSeconds();
            var result = new Dictionary<string, object>
            {
                ["bridge"] = Version,
                ["pid"] = Environment.ProcessId,
                // false means MelonLoader is not delivering frame updates, so /find and /object cannot run.
                ["frameUpdates"] = age >= 0 && age < 5,
                ["control"] = allowControl,
                ["secondsSinceLastFrame"] = Math.Round(age, 3),
            };
            if (age < 0 || age >= 5) return result;
            var game = (Dictionary<string, object>)OnMainThread(() => new Dictionary<string, object>
            {
                ["product"] = Application.productName,
                ["gameVersion"] = Application.version,
                ["unity"] = Application.unityVersion,
                ["scene"] = SceneManager.GetActiveScene().name,
                ["sceneCount"] = SceneManager.sceneCount,
                ["frame"] = Time.frameCount,
                ["timeScale"] = Time.timeScale,
                ["secondsRunning"] = Math.Round(Time.realtimeSinceStartup, 1),
                ["focused"] = Application.isFocused,
                ["runInBackground"] = Application.runInBackground,
            });
            foreach (var pair in game) result[pair.Key] = pair.Value;
            return result;
        }

        static int Limit(Dictionary<string, string> query, int fallback, int max)
        {
            return query.TryGetValue("limit", out string text) && int.TryParse(text, out int n) ? Math.Clamp(n, 1, max) : fallback;
        }

        // A hierarchy path. Siblings often share a name (every wall is called "wall"), so the second one with a
        // name gets "[1]" after it, the third "[2]", and so on; the first carries no mark.
        static string PathOf(Transform transform)
        {
            var parts = new List<string>();
            for (var current = transform; current != null; current = current.parent)
            {
                int earlier = 0;
                var parent = current.parent;
                if (parent != null)
                {
                    string name = current.name;
                    int index = current.GetSiblingIndex();
                    for (int i = 0; i < index; i++) if (parent.GetChild(i).name == name) earlier++;
                }
                parts.Add(earlier == 0 ? current.name : $"{current.name}[{earlier}]");
            }
            parts.Reverse();
            return "/" + string.Join("/", parts);
        }

        // The child a path segment names: an exact name first, then "name[k]" as the k-th later sibling of that name.
        static Transform ChildAt(Transform parent, string segment)
        {
            int count = parent.childCount;
            for (int i = 0; i < count; i++) if (parent.GetChild(i).name == segment) return parent.GetChild(i);
            int open = segment.LastIndexOf('[');
            if (open <= 0 || !segment.EndsWith("]", StringComparison.Ordinal) || !int.TryParse(segment.AsSpan(open + 1, segment.Length - open - 2), out int wanted) || wanted < 1) return null;
            string name = segment.Substring(0, open);
            for (int i = 0; i < count; i++)
            {
                var child = parent.GetChild(i);
                if (child.name == name && wanted-- == 0) return child;
            }
            return null;
        }

        static List<string> ComponentTypes(GameObject go)
        {
            var names = new List<string>();
            foreach (var component in go.GetComponents(Il2CppType.Of<Component>()))
                if (component != null) names.Add(component.GetIl2CppType().Name);
            return names;
        }

        // Scene objects whose name contains `name` and/or that carry a script whose type name contains `component`.
        static object Find(Dictionary<string, string> query)
        {
            query.TryGetValue("name", out string name);
            query.TryGetValue("component", out string component);
            if (string.IsNullOrEmpty(name) && string.IsNullOrEmpty(component))
                throw new HttpError(400, "Pass name and/or component");
            int limit = Limit(query, 50, 200);
            bool includeInactive = query.TryGetValue("inactive", out string inactive) && inactive == "true";
            bool exact = query.TryGetValue("exact", out string exactText) && exactText == "true";
            // near=x,y,z with radius=metres keeps only objects around a point, nearest first.
            Vector3 centre = default;
            float radius = -1;
            if (query.TryGetValue("near", out string near))
            {
                string[] parts = near.Split(',');
                if (parts.Length != 3 || !float.TryParse(parts[0], NumberStyles.Float, Invariant, out float x) || !float.TryParse(parts[1], NumberStyles.Float, Invariant, out float y) || !float.TryParse(parts[2], NumberStyles.Float, Invariant, out float z))
                    throw new HttpError(400, "near must be x,y,z");
                centre = new Vector3(x, y, z);
                radius = query.TryGetValue("radius", out string radiusText) && float.TryParse(radiusText, NumberStyles.Float, Invariant, out float r) && r > 0 ? r : 5;
            }

            var matches = new List<GameObject>();
            var seen = new HashSet<IntPtr>();
            int total = 0;
            void Consider(GameObject go)
            {
                if (go == null || !go.scene.IsValid()) return; // skips prefabs and other assets
                if (!includeInactive && !go.activeInHierarchy) return;
                if (!string.IsNullOrEmpty(name) && go.name.IndexOf(name, StringComparison.OrdinalIgnoreCase) < 0) return;
                if (radius > 0 && Vector3.Distance(go.transform.position, centre) > radius) return;
                if (!seen.Add(go.Pointer)) return;
                total++;
                if (radius > 0 || matches.Count < limit) matches.Add(go);
            }

            if (!string.IsNullOrEmpty(component))
            {
                // Game scripts are MonoBehaviours; built-in components such as Transform are not searched by type.
                foreach (var obj in Resources.FindObjectsOfTypeAll(Il2CppType.Of<MonoBehaviour>()))
                {
                    var behaviour = obj.TryCast<MonoBehaviour>();
                    if (behaviour == null) continue;
                    string typeName = behaviour.GetIl2CppType().Name;
                    if (exact ? !string.Equals(typeName, component, StringComparison.OrdinalIgnoreCase) : typeName.IndexOf(component, StringComparison.OrdinalIgnoreCase) < 0) continue;
                    Consider(behaviour.gameObject);
                }
            }
            else
            {
                foreach (var obj in Resources.FindObjectsOfTypeAll(Il2CppType.Of<GameObject>()))
                    Consider(obj.TryCast<GameObject>());
            }

            if (radius > 0)
            {
                matches.Sort((a, b) => Vector3.Distance(a.transform.position, centre).CompareTo(Vector3.Distance(b.transform.position, centre)));
                if (matches.Count > limit) matches.RemoveRange(limit, matches.Count - limit);
            }
            var results = new List<object>();
            foreach (var go in matches)
            {
                var at = go.transform.position;
                results.Add(new Dictionary<string, object>
                {
                    ["name"] = go.name,
                    ["path"] = PathOf(go.transform),
                    ["active"] = go.activeInHierarchy,
                    ["scene"] = go.scene.name,
                    ["position"] = new[] { at.x, at.y, at.z },
                    ["components"] = ComponentTypes(go),
                });
            }
            return new Dictionary<string, object> { ["total"] = total, ["returned"] = results.Count, ["objects"] = results };
        }

        static GameObject Resolve(string path)
        {
            // Walk down from the scene roots; this also reaches inactive objects and same-named siblings.
            string[] segments = path.Split('/', StringSplitOptions.RemoveEmptyEntries);
            if (segments.Length > 0)
            {
                for (int s = 0; s < SceneManager.sceneCount; s++)
                {
                    foreach (var root in SceneManager.GetSceneAt(s).GetRootGameObjects())
                    {
                        if (root == null || root.name != segments[0]) continue;
                        var current = root.transform;
                        for (int i = 1; i < segments.Length && current != null; i++) current = ChildAt(current, segments[i]);
                        if (current != null) return current.gameObject;
                    }
                }
            }
            // Objects kept across scene loads live in a scene of their own that cannot be listed: search for them.
            foreach (var obj in Resources.FindObjectsOfTypeAll(Il2CppType.Of<GameObject>()))
            {
                var go = obj.TryCast<GameObject>();
                if (go != null && go.scene.IsValid() && go.transform.parent == null && go.name == segments[0])
                {
                    var current = go.transform;
                    for (int i = 1; i < segments.Length && current != null; i++) current = ChildAt(current, segments[i]);
                    if (current != null) return current.gameObject;
                }
            }
            return null;
        }

        static string Cut(string text) => text.Length <= 200 ? text : text.Substring(0, 200) + "...";

        const Il2CppSystem.Reflection.BindingFlags InstanceFields =
            Il2CppSystem.Reflection.BindingFlags.Instance | Il2CppSystem.Reflection.BindingFlags.Public | Il2CppSystem.Reflection.BindingFlags.NonPublic;

        // A field value as text. Calling ToString() on a boxed number or struct through the interop layer
        // reads the wrong memory, so numbers are read from the box directly and structs field by field.
        static string Describe(Il2CppSystem.Object value, int depth)
        {
            if (value == null) return "null";
            var type = value.GetIl2CppType();
            if (type.IsEnum || !type.IsValueType) return value.ToString() ?? "null";
            if (type.IsPrimitive)
            {
                IntPtr data = IL2CPP.il2cpp_object_unbox(value.Pointer);
                switch (type.FullName)
                {
                    case "System.Boolean": return Marshal.ReadByte(data) != 0 ? "true" : "false";
                    case "System.Byte": return Marshal.ReadByte(data).ToString(Invariant);
                    case "System.SByte": return ((sbyte)Marshal.ReadByte(data)).ToString(Invariant);
                    case "System.Int16": return Marshal.ReadInt16(data).ToString(Invariant);
                    case "System.UInt16": return ((ushort)Marshal.ReadInt16(data)).ToString(Invariant);
                    case "System.Char": return ((char)Marshal.ReadInt16(data)).ToString();
                    case "System.Int32": return Marshal.ReadInt32(data).ToString(Invariant);
                    case "System.UInt32": return ((uint)Marshal.ReadInt32(data)).ToString(Invariant);
                    case "System.Int64": return Marshal.ReadInt64(data).ToString(Invariant);
                    case "System.UInt64": return ((ulong)Marshal.ReadInt64(data)).ToString(Invariant);
                    case "System.Single": return BitConverter.Int32BitsToSingle(Marshal.ReadInt32(data)).ToString("R", Invariant);
                    case "System.Double": return BitConverter.Int64BitsToDouble(Marshal.ReadInt64(data)).ToString("R", Invariant);
                    default: return type.Name; // IntPtr and friends: not worth showing
                }
            }
            if (depth >= 2) return type.Name;
            var parts = new List<string>();
            foreach (var field in type.GetFields(InstanceFields))
            {
                if (parts.Count >= 12) { parts.Add("..."); break; }
                string text;
                try { text = Describe(field.GetValue(value), depth + 1); }
                catch { text = "?"; }
                parts.Add(field.Name + "=" + text);
            }
            return type.Name + " {" + string.Join(", ", parts) + "}";
        }

        // One object by its hierarchy path: transform, children, and each component's serialized-style fields as text.
        static object Inspect(Dictionary<string, string> query)
        {
            if (!query.TryGetValue("path", out string path) || path.Length == 0 || path.Length > 1000)
                throw new HttpError(400, "Pass path, as returned by /find");
            var go = Resolve(path);
            if (go == null) throw new HttpError(404, "No scene object at that path");

            var transform = go.transform;
            var children = new List<string>();
            for (int i = 0; i < transform.childCount && i < 100; i++) children.Add(transform.GetChild(i).name);

            var components = new List<object>();
            foreach (var component in go.GetComponents(Il2CppType.Of<Component>()))
            {
                if (component == null) continue;
                var type = component.GetIl2CppType();
                var fields = new Dictionary<string, object>();
                foreach (var field in type.GetFields(InstanceFields))
                {
                    if (fields.Count >= 150) break;
                    string value;
                    try { value = Cut(Describe(field.GetValue(component), 0)); }
                    catch (Exception e) { value = "<unreadable: " + e.GetType().Name + ">"; }
                    fields[field.Name] = new Dictionary<string, object> { ["type"] = field.FieldType.Name, ["value"] = value };
                }
                components.Add(new Dictionary<string, object> { ["type"] = type.FullName, ["fields"] = fields });
            }

            var position = transform.position;
            return new Dictionary<string, object>
            {
                ["name"] = go.name,
                ["path"] = PathOf(transform),
                ["active"] = go.activeInHierarchy,
                ["scene"] = go.scene.name,
                ["layer"] = go.layer,
                ["position"] = new[] { position.x, position.y, position.z },
                ["childCount"] = transform.childCount,
                ["children"] = children,
                ["components"] = components,
            };
        }
    }
}
