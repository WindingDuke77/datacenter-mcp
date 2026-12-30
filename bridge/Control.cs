using System;
using System.Collections;
using System.Collections.Generic;
using System.Text.Json;
using System.Threading;
using Il2CppInterop.Runtime;
using Il2CppInterop.Runtime.InteropTypes.Arrays;
using MelonLoader;
using UnityEngine;
using Flags = Il2CppSystem.Reflection.BindingFlags;

namespace DataCenterMcpBridge
{
    // The part of the bridge that acts on the game, reached only when the player has allowed control.
    // It works through the game's own methods and fields by name, the way the game's buttons do, so it
    // needs no mouse, no keyboard and no window focus. Everything here runs on the game's main thread.
    public partial class Bridge
    {
        const Flags Declared = Flags.DeclaredOnly | Flags.Instance | Flags.Static | Flags.Public | Flags.NonPublic;

        static string Text(JsonElement body, string name, bool required = false)
        {
            if (body.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String)
            {
                string text = value.GetString();
                if (text.Length > 0 && text.Length <= 1000) return text;
            }
            if (required) throw new HttpError(400, $"Pass `{name}` as text");
            return null;
        }

        static float Number(JsonElement value, string what)
        {
            if (value.ValueKind != JsonValueKind.Number || !value.TryGetSingle(out float number) || float.IsNaN(number) || float.IsInfinity(number))
                throw new HttpError(400, $"{what} must be a number");
            return number;
        }

        static float[] Numbers(JsonElement value, int count, string what)
        {
            if (value.ValueKind != JsonValueKind.Array || value.GetArrayLength() != count) throw new HttpError(400, $"{what} must be a list of {count} numbers");
            var numbers = new float[count];
            for (int i = 0; i < count; i++) numbers[i] = Number(value[i], what);
            return numbers;
        }

        // A component of a scene object by type name; a base type's name matches too ("Interact" finds a Wall).
        static Component ComponentOf(GameObject go, string typeName)
        {
            foreach (var component in go.GetComponents(Il2CppType.Of<Component>()))
            {
                if (component == null) continue;
                for (var type = component.GetIl2CppType(); type != null; type = type.BaseType)
                    if (type.Name == typeName) return component;
            }
            throw new HttpError(404, $"That object has no {typeName} component. It has: {string.Join(", ", ComponentTypes(go))}");
        }

        // Static calls reach the game's own classes only, never the system libraries.
        static Il2CppSystem.Type GameType(string name)
        {
            foreach (var assembly in Il2CppSystem.AppDomain.CurrentDomain.GetAssemblies())
            {
                string assemblyName = assembly.GetName().Name;
                if (assemblyName != "Assembly-CSharp" && assemblyName != "Assembly-CSharp-firstpass") continue;
                var type = assembly.GetType(name);
                if (type != null) return type;
            }
            throw new HttpError(404, $"The game has no class named {name}");
        }

        // What a call or a field write is aimed at: a component of a scene object, or a game class for statics.
        static (Il2CppSystem.Object target, Il2CppSystem.Type type) Target(JsonElement body)
        {
            string path = Text(body, "path"), typeName = Text(body, "type");
            if ((path == null) == (typeName == null)) throw new HttpError(400, "Pass either `path` with `component` (a scene object) or `type` (a game class, for static members)");
            if (typeName != null) return (null, GameType(typeName));
            var go = Resolve(path);
            if (go == null) throw new HttpError(404, "No scene object at that path");
            var component = ComponentOf(go, Text(body, "component", required: true));
            return (component, component.GetIl2CppType());
        }

        // A number or a flag as the boxed object the game's reflection expects.
        static unsafe Il2CppSystem.Object BoxValue<T>(T value) where T : unmanaged =>
            new Il2CppSystem.Object(IL2CPP.il2cpp_value_box(Il2CppClassPointerStore<T>.NativeClassPtr, (IntPtr)(&value)));

        static Il2CppSystem.Object Box(JsonElement value, Il2CppSystem.Type wanted, string what)
        {
            if (wanted.IsByRef) throw new HttpError(400, $"{what} is an out or ref parameter, which this bridge cannot pass");
            if (value.ValueKind == JsonValueKind.Null)
            {
                if (wanted.IsValueType) throw new HttpError(400, $"{what} is a {wanted.Name} and cannot be null");
                return null;
            }
            if (wanted.IsEnum)
            {
                if (value.ValueKind == JsonValueKind.String) return Il2CppSystem.Enum.Parse(wanted, value.GetString());
                return Il2CppSystem.Enum.ToObject(wanted, (int)Number(value, what));
            }
            switch (wanted.FullName)
            {
                case "System.String":
                    if (value.ValueKind != JsonValueKind.String) throw new HttpError(400, $"{what} must be text");
                    return new Il2CppSystem.Object(IL2CPP.ManagedStringToIl2Cpp(value.GetString()));
                case "System.Boolean":
                    if (value.ValueKind != JsonValueKind.True && value.ValueKind != JsonValueKind.False) throw new HttpError(400, $"{what} must be true or false");
                    return BoxValue(value.GetBoolean());
                case "System.Int32": return BoxValue((int)Number(value, what));
                case "System.Int64": return BoxValue((long)Number(value, what));
                case "System.UInt64": return BoxValue((ulong)Number(value, what));
                case "System.Byte": return BoxValue((byte)Number(value, what));
                case "System.Single": return BoxValue(Number(value, what));
                case "System.Double": return BoxValue((double)Number(value, what));
                case "UnityEngine.Vector2": { var n = Numbers(value, 2, what); return new Vector2(n[0], n[1]).BoxIl2CppObject(); }
                case "UnityEngine.Vector3": { var n = Numbers(value, 3, what); return new Vector3(n[0], n[1], n[2]).BoxIl2CppObject(); }
                // A rotation is given as pitch, yaw, roll in degrees.
                case "UnityEngine.Quaternion": { var n = Numbers(value, 3, what); return Quaternion.Euler(n[0], n[1], n[2]).BoxIl2CppObject(); }
                case "UnityEngine.Color": { var n = Numbers(value, 4, what); return new Color(n[0], n[1], n[2], n[3]).BoxIl2CppObject(); }
            }
            // Anything else must be a scene object: { "path": ..., "component": ... } or { "path": ... } for the GameObject.
            if (value.ValueKind == JsonValueKind.Object && !wanted.IsValueType)
            {
                var go = Resolve(Text(value, "path", required: true));
                if (go == null) throw new HttpError(404, $"{what}: no scene object at that path");
                string componentName = Text(value, "component");
                if (componentName != null) return ComponentOf(go, componentName);
                if (wanted.FullName == "UnityEngine.GameObject") return go;
                if (wanted.FullName == "UnityEngine.Transform") return go.transform;
                return ComponentOf(go, wanted.Name);
            }
            throw new HttpError(400, $"{what} is a {wanted.FullName}, which this bridge cannot build from JSON");
        }

        // POST /call { path, component, method, args } or { type, method, args }: run one of the game's own methods.
        static object Call(JsonElement body)
        {
            string name = Text(body, "method", required: true);
            var (target, type) = Target(body);
            var args = body.TryGetProperty("args", out var given) && given.ValueKind == JsonValueKind.Array ? given : default;
            int count = args.ValueKind == JsonValueKind.Array ? args.GetArrayLength() : 0;
            if (count > 8) throw new HttpError(400, "At most 8 arguments");

            HttpError lastMismatch = null;
            bool sawName = false;
            for (var owner = type; owner != null; owner = owner.BaseType)
            {
                foreach (var method in owner.GetMethods(Declared))
                {
                    if (method.Name != name) continue;
                    sawName = true;
                    if (method.IsStatic != (target == null)) continue;
                    var parameters = method.GetParameters();
                    if (parameters.Length != count) continue;
                    var boxed = new Il2CppReferenceArray<Il2CppSystem.Object>(count);
                    try { for (int i = 0; i < count; i++) boxed[i] = Box(args[i], parameters[i].ParameterType, $"Argument {i + 1} ({parameters[i].Name})"); }
                    catch (HttpError e) { lastMismatch = e; continue; }

                    var result = method.Invoke(target, boxed);
                    bool started = false;
                    // A method that returns a coroutine does nothing until Unity runs it.
                    if (result != null && method.ReturnType.FullName == "System.Collections.IEnumerator")
                    {
                        var host = target?.TryCast<MonoBehaviour>();
                        if (host == null) throw new HttpError(400, $"{name} returns a coroutine and there is no component to run it on");
                        host.StartCoroutine(result.Cast<Il2CppSystem.Collections.IEnumerator>());
                        started = true;
                    }
                    return new Dictionary<string, object>
                    {
                        ["called"] = $"{owner.Name}.{name}",
                        ["returns"] = method.ReturnType.Name,
                        ["result"] = started ? "coroutine started" : Cut(Describe(result, 0)),
                    };
                }
            }
            if (lastMismatch != null) throw lastMismatch;
            throw new HttpError(404, sawName
                ? $"{type.Name}.{name} exists, but not {(target == null ? "as a static method" : "as an instance method")} with {count} argument(s)"
                : $"{type.Name} has no method named {name}");
        }

        // POST /set { path, component, field, value } or { type, field, value }: write one field.
        static object SetField(JsonElement body)
        {
            string name = Text(body, "field", required: true);
            if (!body.TryGetProperty("value", out var value)) throw new HttpError(400, "Pass `value`");
            var (target, type) = Target(body);
            for (var owner = type; owner != null; owner = owner.BaseType)
            {
                var field = owner.GetField(name, Declared);
                if (field == null) continue;
                if (field.IsStatic != (target == null)) throw new HttpError(400, $"{owner.Name}.{name} is {(field.IsStatic ? "static: pass `type`" : "an instance field: pass `path` and `component`")}");
                string before = Cut(Describe(field.GetValue(target), 0));
                field.SetValue(target, Box(value, field.FieldType, $"{owner.Name}.{name}"));
                return new Dictionary<string, object> { ["field"] = $"{owner.Name}.{name}", ["was"] = before, ["now"] = Cut(Describe(field.GetValue(target), 0)) };
            }
            throw new HttpError(404, $"{type.Name} has no field named {name}");
        }

        static MonoBehaviour Script(string typeName)
        {
            foreach (var obj in Resources.FindObjectsOfTypeAll(Il2CppType.Of<MonoBehaviour>()))
            {
                var behaviour = obj.TryCast<MonoBehaviour>();
                if (behaviour != null && behaviour.gameObject.scene.IsValid() && behaviour.GetIl2CppType().Name == typeName) return behaviour;
            }
            return null;
        }

        static void Invoke(Il2CppSystem.Object target, string method, params Il2CppSystem.Object[] args)
        {
            for (var owner = target.GetIl2CppType(); owner != null; owner = owner.BaseType)
            {
                foreach (var candidate in owner.GetMethods(Declared))
                {
                    if (candidate.Name != method || candidate.GetParameters().Length != args.Length) continue;
                    candidate.Invoke(target, new Il2CppReferenceArray<Il2CppSystem.Object>(args));
                    return;
                }
            }
            throw new HttpError(500, $"The game's {target.GetIl2CppType().Name} no longer has {method}; the bridge needs an update for this game version");
        }

        // POST /player { position, yaw, pitch, walk }: put the player somewhere, turn the view, or walk.
        // Walking goes through the game's character controller, so walls, doors and stairs behave as they do for a player.
        static object MovePlayer(JsonElement body)
        {
            var player = Script("Player");
            if (player == null) throw new HttpError(409, "There is no player yet. Load a save or start a new game first");
            var transform = player.transform;
            var camera = Camera.main;
            // The camera follows the player a frame later, so the eye is tracked as an offset from the player.
            var eye = camera != null ? camera.transform.position - transform.position : Vector3.up * 0.7f;

            bool turn = body.TryGetProperty("yaw", out var yawGiven) | body.TryGetProperty("pitch", out var pitchGiven);
            float yaw = yawGiven.ValueKind == JsonValueKind.Number ? Number(yawGiven, "yaw") : transform.eulerAngles.y;
            float pitch = pitchGiven.ValueKind == JsonValueKind.Number ? Mathf.Clamp(Number(pitchGiven, "pitch"), -89, 89)
                : camera != null ? Mathf.DeltaAngle(0, camera.transform.eulerAngles.x) : 0;

            if (body.TryGetProperty("position", out var positionGiven))
            {
                var p = Numbers(positionGiven, 3, "position");
                // The game's own teleport: it switches the character controller off around the move.
                Invoke(player, "WarpPlayer", new Vector3(p[0], p[1], p[2]).BoxIl2CppObject(), Quaternion.Euler(0, yaw, 0).BoxIl2CppObject());
                turn = true;
            }
            if (turn)
            {
                transform.rotation = Quaternion.Euler(0, yaw, 0);
                // The game's mouse look keeps its own targets and would turn the view back without these.
                var controller = Script("FirstPersonController");
                var look = controller?.GetIl2CppType().GetField("m_MouseLook", Declared)?.GetValue(controller);
                if (look != null)
                {
                    look.GetIl2CppType().GetField("m_CharacterTargetRot", Declared)?.SetValue(look, Quaternion.Euler(0, yaw, 0).BoxIl2CppObject());
                    look.GetIl2CppType().GetField("m_CameraTargetRot", Declared)?.SetValue(look, Quaternion.Euler(pitch, 0, 0).BoxIl2CppObject());
                }
            }

            string blocked = null;
            if (body.TryGetProperty("walk", out var walkGiven))
            {
                var w = Numbers(walkGiven, 2, "walk");
                var controller = player.gameObject.GetComponent(Il2CppType.Of<CharacterController>())?.TryCast<CharacterController>();
                if (controller == null || !controller.enabled) throw new HttpError(409, "The player cannot walk right now (no active character controller)");
                // walk is [right, forward] in metres, relative to where the player faces, capped per request.
                var wanted = Vector3.ClampMagnitude(transform.right * w[0] + transform.forward * w[1], 20);
                var start = transform.position;
                int steps = Mathf.CeilToInt(wanted.magnitude / 0.1f);
                for (int i = 0; i < steps; i++) controller.Move(wanted / steps + Vector3.down * 0.05f);
                var moved = transform.position - start;
                moved.y = 0;
                if (moved.magnitude < wanted.magnitude * 0.9f) blocked = $"Walked {moved.magnitude:0.00} m of {wanted.magnitude:0.00} m: something is in the way";
            }

            var position = transform.position;
            var result = new Dictionary<string, object>
            {
                ["position"] = new[] { position.x, position.y, position.z },
                ["yaw"] = transform.eulerAngles.y,
                ["pitch"] = pitch,
            };
            if (blocked != null) result["blocked"] = blocked;
            // What the crosshair is on, from where the view will be once the turn has been applied.
            if (camera != null)
            {
                var origin = transform.position + eye;
                var direction = Quaternion.Euler(pitch, yaw, 0) * Vector3.forward;
                if (Physics.Raycast(origin, direction, out RaycastHit hit, 50f))
                {
                    var seen = hit.collider.gameObject;
                    var facing = new Dictionary<string, object> { ["path"] = PathOf(seen.transform), ["distance"] = hit.distance, ["components"] = ComponentTypes(seen) };
                    // The nearest thing up the hierarchy that the player could interact with.
                    for (var current = seen.transform; current != null; current = current.parent)
                    {
                        Component interact = null;
                        try { interact = ComponentOf(current.gameObject, "Interact"); } catch (HttpError) { }
                        if (interact == null) continue;
                        facing["interact"] = new Dictionary<string, object> { ["path"] = PathOf(current), ["component"] = interact.GetIl2CppType().Name };
                        break;
                    }
                    result["lookingAt"] = facing;
                }
            }
            return result;
        }

        sealed class Shot
        {
            public int Width;
            public int Height;
            public byte[] Png;
            public Exception Error;
            public readonly ManualResetEventSlim Done = new(false);
        }

        // GET /screenshot?width=N: the frame the game just drew, menus included, scaled down and sent as a PNG.
        // It reads the game's own picture, so the window can sit behind other windows.
        static object Screenshot(Dictionary<string, string> query)
        {
            var shot = new Shot { Width = query.TryGetValue("width", out string text) && int.TryParse(text, out int width) ? Math.Clamp(width, 160, 1920) : 960 };
            OnMainThread(() => { MelonCoroutines.Start(Capture(shot)); return null; });
            if (!shot.Done.Wait(5000)) throw new HttpError(503, "The game drew no frame within 5 seconds. A minimised window draws nothing: restore it (it can stay behind other windows)");
            if (shot.Error != null) throw shot.Error;
            return new Dictionary<string, object> { ["width"] = shot.Width, ["height"] = shot.Height, ["pngBase64"] = Convert.ToBase64String(shot.Png) };
        }

        static readonly uint[] CrcTable = MakeCrcTable();

        static uint[] MakeCrcTable()
        {
            var table = new uint[256];
            for (uint n = 0; n < 256; n++)
            {
                uint c = n;
                for (int k = 0; k < 8; k++) c = (c & 1) != 0 ? 0xEDB88320u ^ (c >> 1) : c >> 1;
                table[n] = c;
            }
            return table;
        }

        static void PngChunk(System.IO.Stream output, string type, byte[] data)
        {
            var head = new byte[8];
            System.Buffers.Binary.BinaryPrimitives.WriteInt32BigEndian(head, data.Length);
            for (int i = 0; i < 4; i++) head[4 + i] = (byte)type[i];
            uint crc = 0xFFFFFFFFu;
            for (int i = 4; i < 8; i++) crc = CrcTable[(crc ^ head[i]) & 0xFF] ^ (crc >> 8);
            foreach (byte value in data) crc = CrcTable[(crc ^ value) & 0xFF] ^ (crc >> 8);
            var tail = new byte[4];
            System.Buffers.Binary.BinaryPrimitives.WriteUInt32BigEndian(tail, crc ^ 0xFFFFFFFFu);
            output.Write(head, 0, 8);
            output.Write(data, 0, data.Length);
            output.Write(tail, 0, 4);
        }

        // The engine's own image encoders hand their result back in a form the interop layer cannot read on
        // Unity 6, so the pixels are taken from the texture's memory and written as a PNG here.
        // pixels: RGB, 3 bytes each, rows from the bottom up, as a Texture2D of format RGB24 keeps them.
        static byte[] EncodePng(IntPtr pixels, int width, int height)
        {
            int stride = width * 3;
            var rows = new byte[(stride + 1) * height];
            for (int y = 0; y < height; y++)
            {
                int row = y * (stride + 1);
                System.Runtime.InteropServices.Marshal.Copy(pixels + (height - 1 - y) * stride, rows, row + 1, stride);
                // Filter 1: each byte as the difference from the pixel on its left, which compresses far better.
                rows[row] = 1;
                for (int i = stride; i > 3; i--) rows[row + i] -= rows[row + i - 3];
            }
            var header = new byte[13];
            System.Buffers.Binary.BinaryPrimitives.WriteInt32BigEndian(header.AsSpan(0), width);
            System.Buffers.Binary.BinaryPrimitives.WriteInt32BigEndian(header.AsSpan(4), height);
            header[8] = 8; // bits per channel
            header[9] = 2; // truecolour
            using var packed = new System.IO.MemoryStream();
            using (var zlib = new System.IO.Compression.ZLibStream(packed, System.IO.Compression.CompressionLevel.Fastest, leaveOpen: true)) zlib.Write(rows, 0, rows.Length);
            using var output = new System.IO.MemoryStream();
            output.Write(new byte[] { 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A }, 0, 8);
            PngChunk(output, "IHDR", header);
            PngChunk(output, "IDAT", packed.ToArray());
            PngChunk(output, "IEND", Array.Empty<byte>());
            return output.ToArray();
        }

        static IEnumerator Capture(Shot shot)
        {
            yield return new WaitForEndOfFrame();
            try
            {
                var full = ScreenCapture.CaptureScreenshotAsTexture();
                int width = Math.Min(shot.Width, full.width), height = Math.Max(1, full.height * width / full.width);
                // An sRGB target keeps the picture's colours as the screen shows them; a plain one comes out washed out.
                var scaled = RenderTexture.GetTemporary(width, height, 0, RenderTextureFormat.ARGB32, RenderTextureReadWrite.sRGB);
                Graphics.Blit(full, scaled);
                var previous = RenderTexture.active;
                RenderTexture.active = scaled;
                var small = new Texture2D(width, height, TextureFormat.RGB24, false);
                small.ReadPixels(new Rect(0, 0, width, height), 0, 0);
                small.Apply();
                RenderTexture.active = previous;
                RenderTexture.ReleaseTemporary(scaled);
                var pixels = small.GetWritableImageData(0);
                if (pixels == IntPtr.Zero) throw new InvalidOperationException("The game gave no pixel data for the picture");
                shot.Png = EncodePng(pixels, width, height);
                shot.Width = width;
                shot.Height = height;
                UnityEngine.Object.Destroy(full);
                UnityEngine.Object.Destroy(small);
            }
            catch (Exception e) { shot.Error = e; }
            shot.Done.Set();
        }
    }
}
