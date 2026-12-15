"""List and test the audio devices this computer offers."""

from __future__ import annotations

from typing import Any, Dict, Optional

__all__ = ["list_audio_devices", "play_test_tone"]


def _sounddevice() -> Any:
    try:
        import sounddevice as sd
    except ImportError as exc:  # pragma: no cover - depends on the install
        raise RuntimeError(
            "sounddevice is not installed. Install it with: pip install sounddevice"
        ) from exc
    return sd


def list_audio_devices() -> Dict[str, Any]:
    """Return every input and output device, plus the current defaults."""
    sd = _sounddevice()
    devices = []
    for index, info in enumerate(sd.query_devices()):
        devices.append(
            {
                "index": index,
                "name": info.get("name", ""),
                "inputs": int(info.get("max_input_channels", 0)),
                "outputs": int(info.get("max_output_channels", 0)),
                "default_samplerate": float(info.get("default_samplerate", 0.0)),
            }
        )
    try:
        default_input, default_output = sd.default.device
    except Exception:  # noqa: BLE001 - older PortAudio builds
        default_input, default_output = -1, -1
    return {
        "devices": devices,
        "default_input": default_input,
        "default_output": default_output,
    }


def play_test_tone(
    device: Optional[int] = None,
    *,
    frequency: float = 440.0,
    seconds: float = 0.4,
    volume: float = 0.2,
) -> Dict[str, Any]:
    """Play a short tone so the user can hear which device was selected."""
    sd = _sounddevice()
    import numpy as np

    sample_rate = 24000
    t = np.linspace(0.0, seconds, int(sample_rate * seconds), endpoint=False)
    tone = (volume * np.sin(2 * np.pi * frequency * t)).astype("float32")
    sd.play(tone, sample_rate, device=device)
    sd.wait()
    name = ""
    try:
        if device is not None:
            name = sd.query_devices(device).get("name", "")
    except Exception:  # noqa: BLE001
        name = ""
    return {"ok": True, "device": device, "name": name}
