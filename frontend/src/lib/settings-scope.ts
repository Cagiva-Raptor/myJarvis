// Which settings follow the user (saved on the server, same on every device)
// and which stay on this device or depend on the OS / hardware.

/** Settings saved per user on the server and synced across devices. */
export const SYNCED_SETTING_KEYS = [
  'theme',
  'defaultModel',
  'defaultAgent',
  'temperature',
  'maxTokens',
  'speechEnabled',
  'voiceOutputEnabled',
  'voiceAutoplay',
  'voiceIds',
  'voiceEngines',
  'voiceEnginesEnabled',
  'speechLanguage',
  'defaultChatLanguage',
  'voiceAutoSend',
  'replyInInputLanguage',
  'googleDriveEnabled',
  'mailPageSize',
] as const;

export type SyncedSettingKey = (typeof SYNCED_SETTING_KEYS)[number];

/** Settings that apply only to this device (connection, camera, HUD, layout). */
export const DEVICE_SETTING_KEYS = [
  'apiUrl',
  'apiKey',
  'fontSize',
  'contextFieldTextScale',
  'backgroundBeam',
  'sidebarOverlay',
  'sidebarCloseOnSelect',
  'browserOpenInJarvis',
  'hudRingScale',
  'hudRingAnchor',
  'hudNativeApp',
  'hudUndocked',
  'hudAutoUndockOnMinimize',
  'handControl',
  'handSkeleton',
  'handRealHand',
  'handScrollReverse',
  'show3dButton',
  'handPreviewOpen',
  'handPreviewDetached',
  'faceOverlay',
  'facePreviewOpen',
  'facePreviewDetached',
  'faceMeshOnScreen',
  'faceAutoIdentify',
  'faceThreshold',
] as const;

const SYNCED_SET = new Set<string>(SYNCED_SETTING_KEYS);

export function isSyncedSetting(key: string): boolean {
  return SYNCED_SET.has(key);
}
