"""Speech subsystem — speech-to-text and text-to-speech backends."""

import importlib

# Only Parakeet is supported for speech-to-text.
for _mod in ("parakeet_cpp", "whisper_stt", "lfm3_stt"):
    try:
        importlib.import_module(f".{_mod}", __name__)
    except ImportError:
        pass

# Optional TTS backends — each registers itself via @TTSRegistry.register()
# kokoro_tts is no longer loaded: its English G2P pulls in a spaCy model that
# myJarvis cannot install, and the failed download killed the server process.
for _mod in ("local_tts", "cartesia_tts", "openai_tts", "libra_tts", "pocket_tts_backend", "piper_tts", "neutts_tts", "lfm3_tts"):
    try:
        importlib.import_module(f".{_mod}", __name__)
    except ImportError:
        pass