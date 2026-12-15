import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Bell, Clock, Play, Plus, Trash2 } from 'lucide-react';
import { apiFetch } from '../../lib/api';

interface Reminder {
  id: string;
  text: string;
  due_at: string | null;
  status: string;
  source: string;
}

interface Batch {
  id: string;
  name: string;
  prompt: string;
  cron: string;
  enabled: number;
  next_run: string | null;
  last_run: string | null;
  last_status: string;
  last_result: string;
  run_count: number;
}

function fmt(value: string | null): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

const cardStyle: React.CSSProperties = {
  background: 'color-mix(in srgb, var(--color-accent) 4%, transparent)',
  border: '1px solid var(--color-border)',
  borderRadius: 2,
  padding: 16,
};

const inputStyle: React.CSSProperties = {
  background: 'var(--color-input-bg)',
  border: '1px solid var(--color-border)',
  borderRadius: 2,
  color: 'var(--color-text)',
  fontSize: 12,
  padding: '6px 8px',
  fontFamily: 'var(--font-hud)',
  width: '100%',
};

/**
 * Reminders and scheduled batches on the Dashboard.
 *
 * Reminders come from "Find reminders" in a chat, or are typed here. A batch is
 * a named prompt with a cron schedule; the server runs it with the normal
 * agent, so it can use tools, and keeps the last result.
 */
export function RoutinesPanel() {
  const [reminders, setReminders] = useState<Reminder[]>([]);
  const [batches, setBatches] = useState<Batch[]>([]);
  const [newReminder, setNewReminder] = useState('');
  const [newDue, setNewDue] = useState('');
  const [showBatchForm, setShowBatchForm] = useState(false);
  const [batchName, setBatchName] = useState('');
  const [batchCron, setBatchCron] = useState('0 7 * * *');
  const [batchPrompt, setBatchPrompt] = useState('');
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [remRes, batchRes] = await Promise.all([
        apiFetch('/v1/reminders'),
        apiFetch('/v1/batches'),
      ]);
      if (remRes.ok) {
        const data = await remRes.json();
        setReminders(data.reminders ?? []);
      }
      if (batchRes.ok) {
        const data = await batchRes.json();
        setBatches(data.batches ?? []);
      }
    } catch {
      // Dashboard is best-effort: a failed load must not break the page.
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const addReminder = async () => {
    const text = newReminder.trim();
    if (!text) return;
    try {
      const res = await apiFetch('/v1/reminders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text,
          due_at: newDue ? new Date(newDue).toISOString() : null,
        }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setNewReminder('');
      setNewDue('');
      await load();
    } catch (e) {
      toast.error(`Could not save reminder: ${e instanceof Error ? e.message : e}`);
    }
  };

  const toggleReminder = async (reminder: Reminder) => {
    const status = reminder.status === 'open' ? 'done' : 'open';
    try {
      const res = await apiFetch(`/v1/reminders/${reminder.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await load();
    } catch (e) {
      toast.error(`Could not update reminder: ${e instanceof Error ? e.message : e}`);
    }
  };

  const deleteBatch = async (id: string) => {
    try {
      const res = await apiFetch(`/v1/batches/${id}`, { method: 'DELETE' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await load();
    } catch (e) {
      toast.error(`Could not delete batch: ${e instanceof Error ? e.message : e}`);
    }
  };

  const toggleBatch = async (batch: Batch) => {
    try {
      const res = await apiFetch(`/v1/batches/${batch.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !batch.enabled }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await load();
    } catch (e) {
      toast.error(`Could not update batch: ${e instanceof Error ? e.message : e}`);
    }
  };

  const runBatch = async (batch: Batch) => {
    setBusy(batch.id);
    toast.info(`Running "${batch.name}"… this can take a minute.`);
    try {
      const res = await apiFetch(`/v1/batches/${batch.id}/run`, { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.detail || `HTTP ${res.status}`);
      if (data?.success) {
        toast.success(`"${batch.name}" finished.`);
      } else {
        toast.error(`"${batch.name}" failed: ${data?.error || 'no result'}`);
      }
      await load();
    } catch (e) {
      toast.error(`Batch failed: ${e instanceof Error ? e.message : e}`);
    } finally {
      setBusy(null);
    }
  };

  const addBatch = async () => {
    if (!batchName.trim() || !batchPrompt.trim() || !batchCron.trim()) {
      toast.error('A batch needs a name, a prompt and a cron schedule.');
      return;
    }
    try {
      const res = await apiFetch('/v1/batches', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: batchName,
          prompt: batchPrompt,
          cron: batchCron,
          enabled: true,
        }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data?.detail || `HTTP ${res.status}`);
      }
      setBatchName('');
      setBatchPrompt('');
      setShowBatchForm(false);
      await load();
    } catch (e) {
      toast.error(`Could not save batch: ${e instanceof Error ? e.message : e}`);
    }
  };

  const now = Date.now();

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 mb-4">
      {/* Reminders */}
      <div style={cardStyle}>
        <div className="flex items-center justify-between mb-3">
          <span
            className="flex items-center gap-2"
            style={{ fontFamily: 'var(--font-hud)', fontSize: 11, letterSpacing: '0.18em', color: 'var(--color-accent)' }}
          >
            <Bell size={13} /> REMINDERS
          </span>
          <span className="text-xs" style={{ color: 'var(--color-text-tertiary)' }}>
            {reminders.filter((r) => r.status === 'open').length} open
          </span>
        </div>

        <div className="flex flex-col gap-2 mb-3">
          <input
            value={newReminder}
            onChange={(e) => setNewReminder(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void addReminder();
            }}
            placeholder="Add a reminder…"
            style={inputStyle}
          />
          <div className="flex gap-2">
            <input
              type="datetime-local"
              value={newDue}
              onChange={(e) => setNewDue(e.target.value)}
              style={{ ...inputStyle, width: 'auto', flex: 1 }}
            />
            <button
              onClick={() => void addReminder()}
              className="inline-flex items-center gap-1 px-2 py-1 rounded cursor-pointer"
              style={{ ...inputStyle, width: 'auto', color: 'var(--color-accent)' }}
            >
              <Plus size={13} /> Add
            </button>
          </div>
        </div>

        <div className="flex flex-col gap-1.5 max-h-64 overflow-y-auto">
          {reminders.length === 0 && (
            <p className="text-xs" style={{ color: 'var(--color-text-tertiary)' }}>
              No reminders. Use “Find reminders” in a chat, or add one above.
            </p>
          )}
          {reminders.map((reminder) => {
            const due = reminder.due_at ? new Date(reminder.due_at).getTime() : null;
            const overdue = due !== null && due < now;
            return (
              <div
                key={reminder.id}
                className="flex items-start gap-2 text-xs"
                style={{
                  borderLeft: `2px solid ${overdue ? 'var(--color-error)' : 'var(--color-border)'}`,
                  paddingLeft: 8,
                  color: reminder.status === 'done' ? 'var(--color-text-tertiary)' : 'var(--color-text)',
                  textDecoration: reminder.status === 'done' ? 'line-through' : 'none',
                }}
              >
                <input
                  type="checkbox"
                  checked={reminder.status === 'done'}
                  onChange={() => void toggleReminder(reminder)}
                  className="mt-0.5 cursor-pointer"
                  aria-label="Mark reminder done"
                />
                <div className="flex-1 min-w-0">
                  <div className="break-words">{reminder.text}</div>
                  {reminder.due_at && (
                    <div
                      className="mt-0.5"
                      style={{
                        fontFamily: 'var(--font-hud)',
                        fontSize: 10,
                        color: overdue ? 'var(--color-error)' : 'var(--color-text-tertiary)',
                      }}
                    >
                      {fmt(reminder.due_at)}
                      {overdue ? ' · overdue' : ''}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Batches */}
      <div style={cardStyle}>
        <div className="flex items-center justify-between mb-3">
          <span
            className="flex items-center gap-2"
            style={{ fontFamily: 'var(--font-hud)', fontSize: 11, letterSpacing: '0.18em', color: 'var(--color-accent)' }}
          >
            <Clock size={13} /> BATCHES
          </span>
          <button
            onClick={() => setShowBatchForm((v) => !v)}
            className="text-xs cursor-pointer"
            style={{ color: 'var(--color-text-tertiary)', background: 'transparent', border: 'none' }}
          >
            {showBatchForm ? 'Close' : '+ New'}
          </button>
        </div>

        {showBatchForm && (
          <div className="flex flex-col gap-2 mb-3">
            <input
              value={batchName}
              onChange={(e) => setBatchName(e.target.value)}
              placeholder="Name (e.g. Morning briefing)"
              style={inputStyle}
            />
            <input
              value={batchCron}
              onChange={(e) => setBatchCron(e.target.value)}
              placeholder="Cron, e.g. 0 7 * * *"
              style={inputStyle}
            />
            <textarea
              value={batchPrompt}
              onChange={(e) => setBatchPrompt(e.target.value)}
              placeholder="Prompt to run"
              rows={3}
              style={{ ...inputStyle, resize: 'vertical' }}
            />
            <button
              onClick={() => void addBatch()}
              className="px-2 py-1 rounded cursor-pointer text-xs"
              style={{ ...inputStyle, color: 'var(--color-accent)' }}
            >
              Save batch
            </button>
          </div>
        )}

        <div className="flex flex-col gap-2 max-h-64 overflow-y-auto">
          {batches.length === 0 && (
            <p className="text-xs" style={{ color: 'var(--color-text-tertiary)' }}>
              No batches yet. A batch is a prompt that runs on a schedule.
            </p>
          )}
          {batches.map((batch) => (
            <div
              key={batch.id}
              className="text-xs"
              style={{ borderLeft: '2px solid var(--color-border)', paddingLeft: 8 }}
            >
              <div className="flex items-center justify-between gap-2">
                <span style={{ color: 'var(--color-text)' }}>{batch.name}</span>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    onClick={() => void runBatch(batch)}
                    disabled={busy === batch.id}
                    title="Run now"
                    className="p-1 cursor-pointer disabled:opacity-40"
                    style={{ color: 'var(--color-accent)', background: 'transparent', border: 'none' }}
                  >
                    <Play size={12} />
                  </button>
                  <button
                    onClick={() => void toggleBatch(batch)}
                    title={batch.enabled ? 'Pause' : 'Resume'}
                    className="px-1 cursor-pointer"
                    style={{
                      fontFamily: 'var(--font-hud)',
                      fontSize: 9,
                      background: 'transparent',
                      border: 'none',
                      color: batch.enabled ? 'var(--color-accent)' : 'var(--color-text-tertiary)',
                    }}
                  >
                    {batch.enabled ? 'ON' : 'OFF'}
                  </button>
                  <button
                    onClick={() => void deleteBatch(batch.id)}
                    title="Delete"
                    className="p-1 cursor-pointer"
                    style={{ color: 'var(--color-text-tertiary)', background: 'transparent', border: 'none' }}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              </div>
              <div style={{ fontFamily: 'var(--font-hud)', fontSize: 10, color: 'var(--color-text-tertiary)' }}>
                {batch.cron} · next {fmt(batch.next_run)} · last {fmt(batch.last_run)}
                {batch.last_status ? ` (${batch.last_status})` : ''}
              </div>
              {batch.last_result && (
                <div
                  className="mt-1"
                  style={{ color: 'var(--color-text-secondary)', fontSize: 11, whiteSpace: 'pre-wrap', maxHeight: 80, overflow: 'hidden' }}
                >
                  {batch.last_result.slice(0, 400)}
                </div>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
