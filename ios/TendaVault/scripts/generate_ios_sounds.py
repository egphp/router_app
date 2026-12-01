#!/usr/bin/env python3
"""
Generate Egyptian Baladi iOS APNs alert sounds (.caf) for TendaVault (تندا).
Uses /home/egphp/public_html/voice/core.php on egphp with Google's native Egyptian Arabic voice
('ar-eg-storyteller-2') and an energetic Cairo Masri Baladi alert delivery style.
"""
from __future__ import annotations

import base64
import json
import subprocess
import sys
import tempfile
import time
from pathlib import Path

SAMPLE_RATE = 24000
VOICE_ID = "ar-eg-storyteller-2"
BALADI_STYLE = (
    "authentic Egyptian Baladi Cairo dialect, loud, clear, energetic, urgent phone alert, "
    "hard Egyptian G for Jeem, Egyptian glottal Qaf, crisp diction, no whispering"
)

SOUNDS: dict[str, dict] = {
    "tenda_attack": {
        "freq": 988,
        "urgent": True,
        "text": "يا ريّس الحق فوراً! فيه هجوم أو محاولة اختراق على شبكة تندا دلوقتي!",
    },
    "tenda_outage": {
        "freq": 880,
        "urgent": True,
        "text": "يا ريّس انتبه! النت فصل أو فيه مشكلة في راوتر تندا، بص عليه حالاً!",
    },
    "tenda_device": {
        "freq": 740,
        "urgent": False,
        "text": "يا ريّس فيه جهاز جديد دخل على الشبكة أو استهلاك نت عالي في تندا!",
    },
    "tenda_test": {
        "freq": 880,
        "urgent": False,
        "text": "أيوة يا ريّس! تنبيهات تندا بصوت مصري بلدي شغّالة مية المية وزي الفل!",
    },
}


def synthesize_remote_pcm(text: str, style: str) -> bytes:
    php_code = (
        '<?php\n'
        'require_once "/home/egphp/public_html/voice/core.php";\n'
        f'$req = ["text" => {json.dumps(text, ensure_ascii=False)}, "style" => {json.dumps(style)}];\n'
        f'$pcm = tts_synthesize_pcm($req, {json.dumps(VOICE_ID)}, "egyptian");\n'
        'if (!$pcm || strlen($pcm) < 4800) { fwrite(STDERR, "TTS_EMPTY\\n"); exit(2); }\n'
        'echo "PCM_B64:" . base64_encode($pcm) . "\\n";\n'
    )
    last_err = ""
    for attempt in range(3):
        proc = subprocess.run(
            ["ssh", "-o", "ConnectTimeout=20", "-o", "ServerAliveInterval=15", "egphp", "sudo", "-n", "-u", "egphp", "php"],
            input=php_code,
            capture_output=True,
            text=True,
            timeout=180,
        )
        if proc.returncode == 0:
            for line in proc.stdout.splitlines():
                if line.startswith("PCM_B64:"):
                    return base64.b64decode(line[len("PCM_B64:") :].strip())
        last_err = f"rc={proc.returncode} {proc.stderr[-300:]}"
        time.sleep(3 * (attempt + 1))
    raise RuntimeError(f"egphp voice/core.php ({VOICE_ID}) TTS failed after retries: {last_err}")


def build_caf(name: str, spec: dict, out_caf: Path) -> None:
    pcm = synthesize_remote_pcm(spec["text"], BALADI_STYLE)
    if len(pcm) < 4800:
        raise RuntimeError(f"PCM too short for {name}: {len(pcm)} bytes")

    f1 = int(spec["freq"])
    f2 = int(round(f1 * (1.333 if spec.get("urgent") else 1.25)))
    with tempfile.TemporaryDirectory() as td:
        raw_pcm = Path(td) / f"{name}.pcm"
        raw_pcm.write_bytes(pcm)
        if spec.get("urgent"):
            chime_inputs = [
                "-f", "lavfi", "-i", f"sine=frequency={f1}:sample_rate={SAMPLE_RATE}:duration=0.11,volume=0.55,afade=t=out:st=0.07:d=0.04",
                "-f", "lavfi", "-i", f"sine=frequency={f2}:sample_rate={SAMPLE_RATE}:duration=0.11,volume=0.60,afade=t=out:st=0.07:d=0.04",
                "-f", "lavfi", "-i", f"sine=frequency={f1}:sample_rate={SAMPLE_RATE}:duration=0.14,volume=0.60,afade=t=out:st=0.09:d=0.05",
                "-f", "lavfi", "-i", f"anullsrc=r={SAMPLE_RATE}:cl=mono:d=0.08",
            ]
            voice_idx = 4
            concat_n = 5
            concat_prefix = "[0:a][1:a][2:a][3:a]"
        else:
            chime_inputs = [
                "-f", "lavfi", "-i", f"sine=frequency={f1}:sample_rate={SAMPLE_RATE}:duration=0.12,volume=0.50,afade=t=out:st=0.08:d=0.04",
                "-f", "lavfi", "-i", f"sine=frequency={f2}:sample_rate={SAMPLE_RATE}:duration=0.16,volume=0.55,afade=t=out:st=0.11:d=0.05",
                "-f", "lavfi", "-i", f"anullsrc=r={SAMPLE_RATE}:cl=mono:d=0.08",
            ]
            voice_idx = 3
            concat_n = 4
            concat_prefix = "[0:a][1:a][2:a]"

        cmd = [
            "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
            *chime_inputs,
            "-f", "s16le", "-ar", str(SAMPLE_RATE), "-ac", "1", "-i", str(raw_pcm),
            "-filter_complex",
            (
                f"[{voice_idx}:a]highpass=f=90,acompressor=threshold=-18dB:ratio=3:attack=5:release=60:makeup=4dB,"
                f"loudnorm=I=-14:TP=-1.0:LRA=7,aresample={SAMPLE_RATE},pan=mono|c0=c0[v];"
                f"{concat_prefix}[v]concat=n={concat_n}:v=0:a=1,alimiter=limit=0.97[out]"
            ),
            "-map", "[out]",
            "-ar", str(SAMPLE_RATE),
            "-ac", "1",
            "-c:a", "pcm_s16le",
            str(out_caf),
        ]
        subprocess.run(cmd, check=True, timeout=30)


def main() -> int:
    only = set(sys.argv[1:])
    app_root = Path(__file__).resolve().parents[1]
    out_dir = app_root / "App" / "Sounds"
    out_dir.mkdir(parents=True, exist_ok=True)
    for name, spec in SOUNDS.items():
        if only and name not in only:
            continue
        target = out_dir / f"{name}.caf"
        print(f"Generating {target.name} ...", flush=True)
        build_caf(name, spec, target)
        print(f"  OK {target.name} ({target.stat().st_size} bytes)", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
