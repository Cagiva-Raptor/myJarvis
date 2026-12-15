/**
 * Messages typed while the app is offline are kept here and sent once the
 * connection returns. The queue lives in localStorage so a reload does not
 * lose it.
 */
export interface QueuedMessage {
  id: string;
  text: string;
  at: number;
}

const KEY = 'myjarvis-offline-queue';

function read(): QueuedMessage[] {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is QueuedMessage =>
        item && typeof item.text === 'string' && typeof item.id === 'string',
    );
  } catch {
    return [];
  }
}

function write(items: QueuedMessage[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(items));
  } catch {
    // Storage full or blocked: the message is gone, but the UI stays alive.
  }
}

export function readQueue(): QueuedMessage[] {
  return read();
}

export function queueSize(): number {
  return read().length;
}

export function enqueueMessage(text: string): QueuedMessage | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const item: QueuedMessage = {
    id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    text: trimmed,
    at: Date.now(),
  };
  write([...read(), item]);
  return item;
}

export function removeFromQueue(id: string): void {
  write(read().filter((item) => item.id !== id));
}

export function clearQueue(): void {
  write([]);
}
