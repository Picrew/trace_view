import type { TraceEvent } from '../core/schema.js';

// Count strings conservatively as UTF-16 without serializing a second copy.
function valueBytes(value: unknown): number {
  if (typeof value === 'string') return value.length * 2;
  if (!value || typeof value !== 'object') return 8;
  const fields = value as Record<string, unknown>;
  let bytes = 32;
  for (const key in fields) bytes += 16 + key.length * 2 + valueBytes(fields[key]);
  return bytes;
}

export function payloadBytes(event: TraceEvent): number {
  switch (event.kind) {
    case 'tool_call':
      return valueBytes(event.input);
    case 'tool_result':
      return valueBytes(event.output) + valueBytes(event.stdout) + valueBytes(event.stderr) + valueBytes(event.structuredPatch);
    case 'error':
      return valueBytes(event.message);
    default:
      return 'text' in event ? valueBytes(event.text) : 0;
  }
}

export function estimateEvents(events: TraceEvent[]): number {
  // Fixed allowance for each event, parser state and derived span.
  let bytes = events.length * 1024;
  for (const event of events) bytes += payloadBytes(event);
  return bytes;
}
