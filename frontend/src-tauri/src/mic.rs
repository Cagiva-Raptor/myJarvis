//! Native microphone capture via CoreAudio (cpal).
//!
//! The macOS WKWebView handed back all-zero samples for the microphone, so the
//! desktop app records natively instead and sends a WAV file to the speech
//! endpoint. The stream lives on its own thread because cpal's `Stream` is not
//! `Send` on macOS.

use std::sync::{mpsc, Arc, Mutex, OnceLock};

struct RecHandle {
    stop_tx: mpsc::Sender<()>,
    join: std::thread::JoinHandle<Result<Vec<u8>, String>>,
}

static REC: OnceLock<Mutex<Option<RecHandle>>> = OnceLock::new();

/// Shared handle to the live sample buffer, so the UI can poll the input level
/// for silence detection while recording.
struct Meter {
    samples: Arc<Mutex<Vec<f32>>>,
    channels: usize,
}

static METER: OnceLock<Mutex<Option<Meter>>> = OnceLock::new();

struct MeterGuard;

impl Drop for MeterGuard {
    fn drop(&mut self) {
        if let Some(slot) = METER.get() {
            if let Ok(mut guard) = slot.lock() {
                *guard = None;
            }
        }
    }
}

/// Current input level: RMS of the loudest channel over the latest frames.
pub fn level() -> f32 {
    let (samples, channels) = {
        let Some(slot) = METER.get() else {
            return 0.0;
        };
        let Ok(guard) = slot.lock() else {
            return 0.0;
        };
        let Some(meter) = guard.as_ref() else {
            return 0.0;
        };
        (meter.samples.clone(), meter.channels)
    };
    if channels == 0 {
        return 0.0;
    }
    let Ok(data) = samples.lock() else {
        return 0.0;
    };
    let total_frames = data.len() / channels;
    let window = total_frames.min(2048);
    if window == 0 {
        return 0.0;
    }
    let start = (total_frames - window) * channels;
    let mut best = 0.0f64;
    for ch in 0..channels {
        let mut sum_sq = 0.0f64;
        for i in 0..window {
            let v = data[start + i * channels + ch] as f64;
            sum_sq += v * v;
        }
        let rms = (sum_sq / window as f64).sqrt();
        if rms > best {
            best = rms;
        }
    }
    best as f32
}

fn encode_wav(samples: &[f32], sample_rate: u32) -> Vec<u8> {
    let data_size = samples.len() * 2;
    let mut out = Vec::with_capacity(44 + data_size);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&((36 + data_size) as u32).to_le_bytes());
    out.extend_from_slice(b"WAVE");
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes()); // PCM
    out.extend_from_slice(&1u16.to_le_bytes()); // mono
    out.extend_from_slice(&sample_rate.to_le_bytes());
    out.extend_from_slice(&(sample_rate * 2).to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&(data_size as u32).to_le_bytes());
    for s in samples {
        let clamped = s.max(-1.0).min(1.0);
        let v = if clamped < 0.0 {
            (clamped * 32768.0) as i16
        } else {
            (clamped * 32767.0) as i16
        };
        out.extend_from_slice(&v.to_le_bytes());
    }
    out
}

fn select_device(host: &cpal::Host, preferred: Option<&str>) -> Result<cpal::Device, String> {
    use cpal::traits::{DeviceTrait, HostTrait};

    let want = preferred.unwrap_or("").trim().to_lowercase();
    if !want.is_empty() {
        if let Ok(devices) = host.input_devices() {
            let mut partial: Option<cpal::Device> = None;
            for device in devices {
                let name = device.name().unwrap_or_default().to_lowercase();
                if name == want {
                    return Ok(device);
                }
                if partial.is_none() && name.contains(&want) {
                    partial = Some(device);
                }
            }
            if let Some(device) = partial {
                return Ok(device);
            }
        }
    }
    host.default_input_device()
        .ok_or_else(|| "No input device".to_string())
}

/// Names of all input devices, for the microphone picker in Settings.
pub fn list_devices() -> Vec<String> {
    use cpal::traits::{DeviceTrait, HostTrait};
    let host = cpal::default_host();
    let mut names = Vec::new();
    if let Ok(devices) = host.input_devices() {
        for device in devices {
            let name = device.name().unwrap_or_default();
            if !name.is_empty() {
                names.push(name);
            }
        }
    }
    names
}

pub fn start(preferred: Option<String>) -> Result<(), String> {
    use cpal::traits::{DeviceTrait, StreamTrait};

    let slot = REC.get_or_init(|| Mutex::new(None));
    let mut guard = slot.lock().map_err(|_| "recorder lock poisoned".to_string())?;
    if guard.is_some() {
        return Ok(());
    }

    let (stop_tx, stop_rx) = mpsc::channel::<()>();
    let (ready_tx, ready_rx) = mpsc::channel::<Result<(), String>>();
    let system_default = preferred
        .as_deref()
        .map(|s| s.trim().is_empty())
        .unwrap_or(true);

    let join = std::thread::spawn(move || -> Result<Vec<u8>, String> {
        let host = cpal::default_host();
        let device = select_device(&host, preferred.as_deref())?;
        let name = device.name().unwrap_or_default();

        let supported = device
            .default_input_config()
            .map_err(|e| format!("No input config: {}", e))?;
        let sample_format = supported.sample_format();
        let sample_rate = supported.sample_rate().0;
        let channels = supported.channels() as usize;
        let config: cpal::StreamConfig = supported.into();

        let samples: Arc<Mutex<Vec<f32>>> = Arc::new(Mutex::new(Vec::new()));
        let buffer = samples.clone();
        let err_fn = |_e| {};
        if let Ok(mut slot) = METER.get_or_init(|| Mutex::new(None)).lock() {
            *slot = Some(Meter {
                samples: samples.clone(),
                channels,
            });
        }
        let _meter_guard = MeterGuard;

        fn push_frames<T>(
            buffer: &Arc<Mutex<Vec<f32>>>,
            data: &[T],
            channels: usize,
            convert: impl Fn(&T) -> f32,
        ) {
            if channels == 0 {
                return;
            }
            if let Ok(mut out) = buffer.lock() {
                out.reserve(data.len());
                for v in data {
                    out.push(convert(v));
                }
            }
        }

        let stream = match sample_format {
            cpal::SampleFormat::F32 => {
                let b = buffer.clone();
                device.build_input_stream(
                    &config,
                    move |data: &[f32], _| push_frames(&b, data, channels, |v| *v),
                    err_fn,
                    None,
                )
            }
            cpal::SampleFormat::I16 => {
                let b = buffer.clone();
                device.build_input_stream(
                    &config,
                    move |data: &[i16], _| push_frames(&b, data, channels, |v| *v as f32 / 32768.0),
                    err_fn,
                    None,
                )
            }
            cpal::SampleFormat::U16 => {
                let b = buffer.clone();
                device.build_input_stream(
                    &config,
                    move |data: &[u16], _| {
                        push_frames(&b, data, channels, |v| (*v as f32 - 32768.0) / 32768.0)
                    },
                    err_fn,
                    None,
                )
            }
            other => Err(cpal::BuildStreamError::BackendSpecific {
                err: cpal::BackendSpecificError {
                    description: format!("Unsupported sample format: {:?}", other),
                },
            }),
        }
        .map_err(|e| format!("Could not open microphone: {}", e))?;

        stream
            .play()
            .map_err(|e| format!("Could not start microphone: {}", e))?;

        let _ = ready_tx.send(Ok(()));

        // Wait until the frontend asks to stop, then drop the stream.
        let _ = stop_rx.recv();
        drop(stream);

        let data = samples
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default();
        let frames = if channels == 0 { 0 } else { data.len() / channels };
        let mut ch_rms: Vec<f64> = Vec::with_capacity(channels);
        for ch in 0..channels {
            let mut sum_sq = 0f64;
            for i in 0..frames {
                let v = data[i * channels + ch];
                sum_sq += (v as f64) * (v as f64);
            }
            ch_rms.push(if frames > 0 { (sum_sq / frames as f64).sqrt() } else { 0.0 });
        }
        let best_ch = (0..channels)
            .max_by(|a, b| ch_rms[*a].partial_cmp(&ch_rms[*b]).unwrap_or(std::cmp::Ordering::Equal))
            .unwrap_or(0);
        let mono: Vec<f32> = (0..frames).map(|i| data[i * channels + best_ch]).collect();
        let mut sum_sq = 0f64;
        let mut peak = 0f32;
        for v in &mono {
            sum_sq += (*v as f64) * (*v as f64);
            if v.abs() > peak {
                peak = v.abs();
            }
        }
        let rms = if mono.is_empty() {
            0.0
        } else {
            (sum_sq / mono.len() as f64).sqrt()
        };
        if mono.is_empty() || (rms < 0.0015 && peak < 0.01) {
            let hint = if system_default {
                "Dit is de systeemstandaard. Kies een werkende microfoon in Systeeminstellingen → Geluid → Invoer, of hier in Instellingen → Audio devices."
            } else {
                "Kies een andere microfoon in Instellingen → Audio devices."
            };
            return Err(format!(
                "Geen geluid opgenomen van microfoon '{}' (lijkt niet aangesloten of staat uit). {}",
                name, hint
            ));
        }
        Ok(encode_wav(&mono, sample_rate))
    });

    match ready_rx.recv_timeout(std::time::Duration::from_secs(5)) {
        Ok(Ok(())) => {
            *guard = Some(RecHandle { stop_tx, join });
            Ok(())
        }
        Ok(Err(e)) => {
            let _ = stop_tx.send(());
            let _ = join.join();
            Err(e)
        }
        Err(e) => {
            let _ = join.join();
            Err(format!("Microphone start timed out: {}", e))
        }
    }
}

pub fn stop() -> Result<Vec<u8>, String> {
    let slot = REC.get_or_init(|| Mutex::new(None));
    let handle = {
        let mut guard = slot
            .lock()
            .map_err(|_| "recorder lock poisoned".to_string())?;
        guard.take()
    };
    let Some(handle) = handle else {
        return Err("Not recording".to_string());
    };
    let _ = handle.stop_tx.send(());
    match handle.join.join() {
        Ok(result) => result,
        Err(_) => Err("Microphone thread stopped unexpectedly".to_string()),
    }
}
