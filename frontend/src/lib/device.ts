// Stable per-browser device identity. Conversations are tagged with this so
// the history list can show which device a chat came from once several
// devices sync their sessions to the same server.

const DEVICE_KEY = 'myjarvis-device';

export interface DeviceIdentity {
  id: string;
  name: string;
}

function describeDevice(): string {
  const nav = navigator as Navigator & {
    userAgentData?: { platform?: string };
  };
  const rawPlatform = nav.userAgentData?.platform || navigator.platform || '';
  const ua = navigator.userAgent || '';

  let platform = rawPlatform;
  if (/iPhone/i.test(ua)) platform = 'iPhone';
  else if (/iPad/i.test(ua)) platform = 'iPad';
  else if (/Android/i.test(ua)) platform = 'Android';
  else if (/Mac/i.test(rawPlatform) || /Mac OS X/i.test(ua)) platform = 'Mac';
  else if (/Win/i.test(rawPlatform)) platform = 'Windows';
  else if (/Linux/i.test(rawPlatform)) platform = 'Linux';

  let browser = '';
  if (/Edg\//.test(ua)) browser = 'Edge';
  else if (/OPR\//.test(ua)) browser = 'Opera';
  else if (/Chrome\//.test(ua) && !/Chromium/.test(ua)) browser = 'Chrome';
  else if (/Firefox\//.test(ua)) browser = 'Firefox';
  else if (/Safari\//.test(ua)) browser = 'Safari';

  const parts = [platform, browser].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : 'This device';
}

export function getDeviceIdentity(): DeviceIdentity {
  try {
    const raw = localStorage.getItem(DEVICE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<DeviceIdentity>;
      if (parsed.id) {
        return { id: String(parsed.id), name: String(parsed.name || describeDevice()) };
      }
    }
  } catch {
    // fall through and mint a fresh identity
  }

  const identity: DeviceIdentity = {
    id: `dev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    name: describeDevice(),
  };
  try {
    localStorage.setItem(DEVICE_KEY, JSON.stringify(identity));
  } catch {
    // storage unavailable: identity stays in memory for this tab
  }
  return identity;
}
