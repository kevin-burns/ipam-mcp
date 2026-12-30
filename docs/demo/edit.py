#!/usr/bin/env python3
"""Cut the VHS takes into one narrated, captioned demo.

  python3 docs/demo/edit.py docs/demo/edit.json <voice-dir> <out.mp4>

edit.json lists the pieces in order. Each piece is a still card (an image held for some
seconds) or a cut from a take, optionally sped up. A piece may start a narration line: its
caption shows and its voice plays from the start of that piece. Writes <out>.mp4 (master),
<out>-web.mp4, <out>.srt and <out>.jpg. Captions are drawn with rsvg-convert, because this
ffmpeg has no drawtext or subtitles filter.

Needs ffmpeg, ffprobe and rsvg-convert. Voice files come from voice.sh (01.wav, 02.wav, ...).
"""
import json, subprocess, sys, tempfile, textwrap
from pathlib import Path
from xml.sax.saxutils import escape

HERE = Path(__file__).resolve().parent
W, H = 1280, 760

def run(*args):
    # -nostdin: ffmpeg would otherwise read the keyboard for its q/? commands.
    if args[0] == "ffmpeg":
        args = (args[0], "-nostdin", *args[1:])
    subprocess.run(args, check=True, stdin=subprocess.DEVNULL)

def duration(path):
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(path)], capture_output=True, text=True, check=True)
    return float(out.stdout)

def caption_png(text, path):
    """A caption bar in the IPAM Planner palette: dark panel, light text, teal rule."""
    lines = textwrap.wrap(text, 64)
    lh, pad = 40, 18
    h = pad * 2 + lh * len(lines)
    y0 = H - h - 28
    tspans = "".join(f'<text x="{W/2}" y="{y0 + pad + 29 + i*lh}" text-anchor="middle">{escape(l)}</text>' for i, l in enumerate(lines))
    svg = f'''<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}">
  <rect x="80" y="{y0}" width="{W-160}" height="{h}" fill="#0e1a28" fill-opacity="0.92" stroke="#5cc6cc" stroke-width="2"/>
  <g font-family="Avenir Next, Helvetica Neue, Arial, sans-serif" font-size="28" font-weight="600" fill="#e2eaf1">{tspans}</g>
</svg>'''
    svg_path = path.with_suffix(".svg")
    svg_path.write_text(svg)
    run("rsvg-convert", "-w", str(W), "-h", str(H), str(svg_path), "-o", str(path))

def main(edl_path, voice_dir, out):
    edl = json.loads(Path(edl_path).read_text())
    rows = [l.split("\t") for l in (HERE / "narration.tsv").read_text().splitlines() if l and not l.startswith("#")]
    captions = [r[0] for r in rows]
    voice_dir, out = Path(voice_dir), Path(out)
    tmp = Path(tempfile.mkdtemp(prefix="ipam-mcp-edit-"))

    # 1. Render every piece to the same size, rate and codec, so they concatenate cleanly.
    parts, t, cues = [], 0.0, []
    for i, piece in enumerate(edl["pieces"]):
        part = tmp / f"part{i:02}.mp4"
        if "card" in piece:
            run("ffmpeg", "-v", "error", "-y", "-loop", "1", "-t", str(piece["seconds"]), "-i", str(HERE / piece["card"]),
                "-vf", f"scale={W}:-2,pad={W}:{H}:(ow-iw)/2:(oh-ih)/2:color=0x0e1a28,fps=30,format=yuv420p",
                "-c:v", "libx264", "-crf", "16", str(part))
        else:
            speed = piece.get("speed", 1)
            run("ffmpeg", "-v", "error", "-y", "-ss", str(piece["from"]), "-to", str(piece["to"]), "-i", str(HERE / piece["take"]),
                "-vf", f"setpts=PTS/{speed},scale={W}:{H},fps=30,format=yuv420p", "-an", "-c:v", "libx264", "-crf", "16", str(part))
        if "line" in piece:
            cues.append((t + piece.get("delay", 0.3), piece["line"]))
        t += duration(part)
        parts.append(part)
    total = t
    listing = tmp / "parts.txt"
    listing.write_text("".join(f"file '{p}'\n" for p in parts))
    joined = tmp / "joined.mp4"
    run("ffmpeg", "-v", "error", "-y", "-f", "concat", "-safe", "0", "-i", str(listing), "-c", "copy", str(joined))

    # 2. Captions: each shows from its cue until the next cue (or the end), at most its voice + 1.5 s.
    spans = []
    for k, (start, n) in enumerate(cues):
        nxt = cues[k + 1][0] if k + 1 < len(cues) else total
        end = min(nxt - 0.1, start + duration(voice_dir / f"{n:02}.wav") + 1.5)
        spans.append((start, end, n))
    srt = out.with_suffix(".srt")
    ts = lambda s: f"{int(s//3600):02}:{int(s%3600//60):02}:{int(s%60):02},{int(round(s%1*1000)):03}"
    srt.write_text("".join(f"{i+1}\n{ts(a)} --> {ts(b)}\n{captions[n-1]}\n\n" for i, (a, b, n) in enumerate(spans)))

    inputs, vchain, achain = ["-i", str(joined)], "[0:v]", ""
    for k, (a, b, n) in enumerate(spans):
        png = tmp / f"cap{n:02}.png"
        caption_png(captions[n - 1], png)
        inputs += ["-loop", "1", "-t", f"{total:.2f}", "-i", str(png)]
        nxt = f"[v{k}]"
        vchain += f"[{k+1}:v]overlay=0:0:enable='between(t,{a:.2f},{b:.2f})'{nxt};{nxt}" if k + 1 < len(spans) else f"[{k+1}:v]overlay=0:0:enable='between(t,{a:.2f},{b:.2f})'[vout]"
    # Video and narration are rendered apart and then joined: in one filter graph this ffmpeg
    # stalled at full CPU (measured 2026-12-30: video alone 8 s, audio alone 2 s, together >40 s).
    captioned = tmp / "captioned.mp4"
    run("ffmpeg", "-v", "error", "-y", *inputs, "-filter_complex", vchain, "-map", "[vout]",
        "-c:v", "libx264", "-crf", "18", "-preset", "slow", "-pix_fmt", "yuv420p", "-t", f"{total:.2f}", str(captioned))
    ainputs = []
    for k, (a, _, n) in enumerate(spans):
        ainputs += ["-i", str(voice_dir / f"{n:02}.wav")]
        ms = int(a * 1000)
        achain += f"[{k}:a]adelay={ms}|{ms}[a{k}];"
    achain += "".join(f"[a{k}]" for k in range(len(spans))) + f"amix=inputs={len(spans)}:normalize=0,apad=whole_dur={total:.2f},loudnorm=I=-16:TP=-1.5:LRA=11[aout]"
    voice = tmp / "voice.m4a"
    run("ffmpeg", "-v", "error", "-y", *ainputs, "-filter_complex", achain, "-map", "[aout]",
        # 128k: ffmpeg 9.1's aac encoder hangs at 192k on this mono track (96k-160k take 1 s).
        "-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-t", f"{total:.2f}", str(voice))
    run("ffmpeg", "-v", "error", "-y", "-i", str(captioned), "-i", str(voice), "-map", "0:v", "-map", "1:a",
        "-c", "copy", "-t", f"{total:.2f}", "-movflags", "+faststart", str(out))
    web = out.with_name(out.stem + "-web.mp4")
    run("ffmpeg", "-v", "error", "-y", "-i", str(out), "-c:v", "libx264", "-crf", "30", "-preset", "slow", "-tune", "stillimage",
        "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "64k", "-ac", "1", "-movflags", "+faststart", str(web))
    run("ffmpeg", "-v", "error", "-y", "-ss", "1", "-i", str(out), "-frames:v", "1", "-q:v", "4", str(out.with_suffix(".jpg")))
    print(f"{out}  {duration(out):.1f}s   web {web.stat().st_size // 1024} KB   captions {len(spans)}  {srt}")

if __name__ == "__main__":
    main(*sys.argv[1:4])
