// MUCOM88 compile sidecar (Phase 1 prototype).
//
// Runs inside the isolated compile job directory as a separate process.
// Usage: mucom-sidecar <input.muc> <output.mub> <result.json>
//
// - Compiles with mucomDotNET Compiler (library API) and writes the MUB.
// - Dumps diagnostics (row/col), CompilerInfo totals and the MmlDatum[]
//   stream (with linePos) as JSON for trace generation on the adapter side.
// - After a successful compile, runs the mucomDotNET Driver over the MUB
//   at 44100 Hz (one Rendering() call per sample, same as the upstream
//   VGM tool) and records the sample position of every driver tick
//   (PL_SND timer interrupt). This is the Driver-Wait-derived
//   clock->sample map required for source-accurate trace timing
//   (docs/04_TRACE_SPEC.md §5.1/§7 condition 5). Song-loop songs are
//   rendered for 2 loop iterations so the adapter can verify that the
//   second pass has the same duration as the first.
// - Append files (#voice/#pcm/artwork, defaults voice.dat/mucompcm*.bin)
//   are resolved ONLY inside the job directory; path traversal is refused
//   and recorded. Missing files return null (compiler proceeds) and are
//   recorded so the adapter can diagnose explicitly-named missing files.
// - Exit code is NOT a success signal (mucomDotNET returns 0 on compile
//   errors); the adapter judges by result.json + artifact inspection.
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.Json;

class Sidecar
{
    static string jobDir;
    static List<string> requested = new List<string>();
    static List<string> missing = new List<string>();
    static List<string> refused = new List<string>();

    static Stream AppendFileReader(string arg)
    {
        if (string.IsNullOrEmpty(arg)) return null;
        requested.Add(arg);
        // Resolve inside the job directory only. Reject absolute paths,
        // drive letters, NUL and any ".." escape after normalization.
        // Backslashes are normalized to slashes first: upstream samples
        // write ".\pcm\Kick1.wav", which is a literal filename character
        // on Linux and would silently not resolve (measured 2026-12-22).
        string name = arg.Trim().Trim('"').Replace('\\', '/');
        if (name.IndexOf('\0') >= 0 || Path.IsPathRooted(name) ||
            (name.Length >= 2 && char.IsLetter(name[0]) && name[1] == ':'))
        {
            refused.Add(arg);
            return null;
        }
        string full = Path.GetFullPath(Path.Combine(jobDir, name));
        string root = Path.GetFullPath(jobDir);
        if (!full.StartsWith(root + Path.DirectorySeparatorChar, StringComparison.Ordinal))
        {
            refused.Add(arg);
            return null;
        }
        if (!File.Exists(full))
        {
            missing.Add(arg);
            return null;
        }
        // Refuse symlinks pointing outside the job directory.
        var fi = new FileInfo(full);
        if (fi.LinkTarget != null)
        {
            string target = Path.GetFullPath(Path.Combine(Path.GetDirectoryName(full), fi.LinkTarget));
            if (!target.StartsWith(root + Path.DirectorySeparatorChar, StringComparison.Ordinal))
            {
                refused.Add(arg);
                return null;
            }
        }
        try
        {
            return new FileStream(full, FileMode.Open, FileAccess.Read, FileShare.Read);
        }
        catch (IOException)
        {
            missing.Add(arg);
            return null;
        }
    }

    // --- Driver timing ---------------------------------------------------
    // Rendering() advances the chip timers by one sample; when a timer
    // flag is set, PL_SND() processes exactly one MML clock tick for all
    // parts. PL_SND first calls updateTimer(), which writes the timer
    // control register pair (PLSET1, PLSET2) to the current timer chip:
    //   TimerB normal 0x38/0x3a, TimerB effect 0x78/0x7a,
    //   TimerA normal 0x34/0x35, TimerA effect 0x74/0x75
    // (addr 0x27, or 0x14 on the OPM chip). That pair is the tick marker.
    // Writes during the n-th Rendering() call (0-based) carry VGM sample
    // timestamp n, matching the upstream VGM tool's wait accounting.
    // The adapter validates the tick count against CompilerInfo totals;
    // a mismatch (e.g. user MML writing the same register pair directly)
    // downgrades trace precision instead of trusting the map.
    static List<(int chip, int port, int addr, int data)> tickWrites =
        new List<(int, int, int, int)>();

    static bool IsTickPair((int chip, int port, int addr, int data) a,
                           (int chip, int port, int addr, int data) b)
    {
        if (a.chip != b.chip || a.port != 0 || b.port != 0) return false;
        if (a.addr != b.addr || (a.addr != 0x27 && a.addr != 0x14)) return false;
        return (a.data == 0x38 && b.data == 0x3a) ||
               (a.data == 0x78 && b.data == 0x7a) ||
               (a.data == 0x34 && b.data == 0x35) ||
               (a.data == 0x74 && b.data == 0x75);
    }

    // Returns timing object, or null with error set. Never throws.
    static object MeasureTiming(string mubPath, bool hasSongLoop, out string error)
    {
        error = null;
        try
        {
            var actions = new List<musicDriverInterface.ChipAction>();
            for (int c = 0; c < 5; c++)
            {
                int chip = c;
                actions.Add(new mucomDotNET.Common.mucomChipAction(
                    dat => tickWrites.Add((chip, dat.port, dat.address, dat.data)),
                    null, null));
            }
            byte[] src = File.ReadAllBytes(mubPath);
            var bl = new List<musicDriverInterface.MmlDatum>();
            foreach (byte b in src) bl.Add(new musicDriverInterface.MmlDatum(b));

            var drv = new mucomDotNET.Driver.Driver();
            drv.Init(actions, bl.ToArray(), AppendFileReader,
                new object[] { false, true, false, mubPath });
            int loopCountUsed = hasSongLoop ? 2 : 1;
            drv.SetLoopCount(loopCountUsed);
            drv.StartRendering(44100, new Tuple<string, int>[] {
                Tuple.Create("YM2608", 7987200), Tuple.Create("YM2608", 7987200),
                Tuple.Create("YM2610B", 8000000), Tuple.Create("YM2610B", 8000000),
                Tuple.Create("YM2151", 3579545) });
            drv.MusicSTART(0);

            var tickSamples = new List<long>();
            long sample = 0;
            const long maxSamples = 44100L * 1800; // 30 min hard cap
            const int maxTicks = 4_000_000;
            int status = 1;
            while (sample < maxSamples)
            {
                tickWrites.Clear();
                drv.Rendering();
                for (int i = 0; i + 1 < tickWrites.Count; i++)
                {
                    if (IsTickPair(tickWrites[i], tickWrites[i + 1]))
                    {
                        tickSamples.Add(sample);
                        break;
                    }
                }
                sample++;
                status = drv.GetStatus();
                if (status <= 0) break;
                if (tickSamples.Count > maxTicks) break;
            }
            try { drv.MusicSTOP(); drv.StopRendering(); } catch { /* ignore */ }

            if (status > 0)
            {
                error = "driver did not finish within sample/tick cap";
                return null;
            }
            if (status < 0)
            {
                error = "driver reported error status";
                return null;
            }
            if (tickSamples.Count == 0)
            {
                error = "no driver ticks recorded";
                return null;
            }
            return new
            {
                sampleRate = 44100,
                loopCountUsed,
                tickSamples,
                totalSamples = sample,
            };
        }
        catch (Exception ex)
        {
            error = "driver timing failed: " + ex.GetType().Name;
            return null;
        }
    }

    static object DiagList(List<Tuple<int, int, string>> list)
    {
        var outList = new List<object>();
        if (list != null)
            foreach (var e in list)
                outList.Add(new { row = e.Item1, col = e.Item2, message = e.Item3 });
        return outList;
    }

    static int Main(string[] args)
    {
        Encoding.RegisterProvider(CodePagesEncodingProvider.Instance);
        if (args.Length < 3)
        {
            Console.Error.WriteLine("usage: mucom-sidecar <input.muc> <output.mub> <result.json>");
            return 2;
        }
        string input = Path.GetFullPath(args[0]);
        string outputMub = Path.GetFullPath(args[1]);
        string resultJson = Path.GetFullPath(args[2]);
        jobDir = Path.GetDirectoryName(input);

        var compiler = new mucomDotNET.Compiler.Compiler();
        compiler.Init();

        bool success = false;
        object datumsJson = new List<object>();
        try
        {
            // First pass: datum stream + diagnostics.
            // MmlDatum lives in musicDriverInterface.dll (MIT); use var so
            // this sidecar does not depend on its namespace layout.
            var dat = default(musicDriverInterface.MmlDatum[]);
            using (var fs = File.OpenRead(input))
            {
                dat = compiler.Compile(fs, AppendFileReader);
            }
            var info = compiler.GetCompilerInfo();
            bool hasErrors = info != null && info.errorList != null && info.errorList.Count > 0;

            var datumList = new List<object>();
            if (dat != null)
            {
                foreach (var d in dat)
                {
                    var lp = d.linePos;
                    datumList.Add(new
                    {
                        type = d.type.ToString(),
                        dat = (int)d.dat,
                        args = d.args == null ? new int[0] : d.args.Select(a => Convert.ToInt32(a)).ToArray(),
                        linePos = lp == null ? null : (object)new
                        {
                            row = lp.row,
                            col = lp.col,
                            length = lp.length,
                            part = lp.part,
                            chip = lp.chip,
                            ch = lp.ch,
                            aliesName = lp.aliesName,
                            aliesDepth = lp.aliesDepth,
                        },
                    });
                }
            }
            datumsJson = datumList;

            // Second pass: MUB bytes (only when the first pass had no errors).
            if (!hasErrors && dat != null)
            {
                var compiler2 = new mucomDotNET.Compiler.Compiler();
                compiler2.Init();
                using (var fs = File.OpenRead(input))
                using (var ms = new MemoryStream())
                using (var buffered = new BufferedStream(ms))
                {
                    bool ok = compiler2.Compile(fs, buffered, AppendFileReader);
                    buffered.Flush();
                    if (ok && ms.Length > 0)
                    {
                        File.WriteAllBytes(outputMub, ms.ToArray());
                        success = true;
                    }
                }
            }

            // Driver timing map (only meaningful on compile success).
            object timing = null;
            string timingError = null;
            if (success)
            {
                bool hasSongLoop = info != null && info.loopCount != null &&
                    info.loopCount.Any(n => n > 0);
                timing = MeasureTiming(outputMub, hasSongLoop, out timingError);
            }

            var result = new
            {
                success,
                timing,
                timingError,
                errors = DiagList(info?.errorList),
                warnings = DiagList(info?.warningList),
                totalCount = info?.totalCount ?? new List<int>(),
                loopCount = info?.loopCount ?? new List<int>(),
                partName = info?.partName ?? new List<string>(),
                requestedFiles = requested,
                missingFiles = missing,
                refusedFiles = refused,
                datums = datumsJson,
            };
            File.WriteAllText(resultJson, JsonSerializer.Serialize(result), new UTF8Encoding(false));
            return 0;
        }
        catch (Exception ex)
        {
            // Never leak stack traces to the user; adapter maps this to a
            // worker-crash diagnostic. Message goes to stderr (internal log).
            Console.Error.WriteLine(ex.GetType().Name + ": " + ex.Message);
            var result = new
            {
                success = false,
                timing = (object)null,
                timingError = (string)null,
                errors = new[] { new { row = -1, col = -1, message = "sidecar exception: " + ex.GetType().Name } },
                warnings = new object[0],
                totalCount = new List<int>(),
                loopCount = new List<int>(),
                partName = new List<string>(),
                requestedFiles = requested,
                missingFiles = missing,
                refusedFiles = refused,
                datums = datumsJson,
            };
            try { File.WriteAllText(resultJson, JsonSerializer.Serialize(result), new UTF8Encoding(false)); }
            catch { /* adapter will report missing result */ }
            return 1;
        }
    }
}
