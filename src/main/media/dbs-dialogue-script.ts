// Keep the embedded worker in the module graph for both Vite and standalone esbuild.
// It is passed as one argv item, never interpolated into a shell command.
export const dbsDialogueScript = String.raw`"""Run the local DBS-TIGER-DnR speech/music/effects separator."""

import os
from pathlib import Path
import sys

root = Path(sys.argv[1])
sys.path.insert(0, str(root / "packages"))
os.environ["HF_HUB_OFFLINE"] = "1"

# Only local weights are supported. Check before importing the heavy runtime, and
# expose a stable setup failure to both the read-only probe and the executor.
if not (root / "model" / "config.json").is_file():
    sys.exit("FC_DBS_MODEL_UNAVAILABLE")
try:
    import numpy as np
    import soundfile as sf
    import torch
    from dbs.engine import separate
    from dbs.models import DBSTIGER
except (ImportError, OSError):
    sys.exit("FC_DBS_RUNTIME_UNAVAILABLE")

torch.set_num_threads(min(6, os.cpu_count() or 1))
try:
    model = DBSTIGER.from_pretrained(str(root / "model"), local_files_only=True).eval()
except Exception:
    sys.exit("FC_DBS_MODEL_UNAVAILABLE")
if len(sys.argv) == 2:
    sys.exit(0)

source, vocals_path, *backing_path = sys.argv[2:]
audio, rate = sf.read(source, dtype="float32", always_2d=True)
if rate != 44100 or not len(audio):
    raise ValueError("DBS-TIGER requires nonempty 44.1 kHz audio")

mixture = torch.from_numpy(audio.mean(axis=1)).view(1, 1, -1)
with torch.inference_mode():
    music, effects, speech = separate(
        model, mixture,
        {"mode": "chunked", "chunk_seconds": 6.0, "hop_seconds": 3.0},
        sample_rate=rate,
    )[0].cpu().numpy()

if not all(len(stem) == len(audio) and np.isfinite(stem).all()
           for stem in (music, effects, speech)):
    raise ValueError("DBS-TIGER returned an invalid audio track")

sf.write(vocals_path, speech, rate, subtype="PCM_24")
if backing_path:
    sf.write(backing_path[0], music + effects, rate, subtype="PCM_24")
`
