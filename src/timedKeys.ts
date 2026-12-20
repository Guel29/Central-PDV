/**
 * Bounded numeric keyboard bursts, never USB/HID redirection.
 * Ported from smartpdv/timed_keys.py.
 */

export interface TimedKeyEvent {
  key: string;
  code: string;
  action: 'down' | 'up';
  at_ms: number;
}

export interface KeySequenceEvent {
  kind: 'key_sequence';
  events: TimedKeyEvent[];
}

export function validSequence(event: unknown): event is KeySequenceEvent {
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    return false;
  }
  const record = event as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 2 || record.kind !== 'key_sequence' || !Array.isArray(record.events)) {
    return false;
  }
  const events = record.events;
  if (events.length < 8 || events.length > 64) {
    return false;
  }

  const held = new Set<string>();
  let digits = 0;
  let last = 0;
  let ending = false;

  for (let i = 0; i < events.length; i++) {
    const item = events[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return false;
    }
    const rec = item as Record<string, unknown>;
    const itemKeys = Object.keys(rec);
    if (
      itemKeys.length !== 4 ||
      !('key' in rec) ||
      !('code' in rec) ||
      !('action' in rec) ||
      !('at_ms' in rec)
    ) {
      return false;
    }

    const { key, code, action, at_ms: stamp } = rec;
    if (
      typeof stamp !== 'number' ||
      !Number.isInteger(stamp) ||
      stamp < last ||
      stamp > 250 ||
      (i === 0 && stamp !== 0)
    ) {
      return false;
    }
    last = stamp;

    if (typeof key !== 'string' || typeof code !== 'string') {
      return false;
    }

    const digit =
      key.length === 1 &&
      key >= '0' &&
      key <= '9' &&
      (code === `Digit${key}` || code === `Numpad${key}`);
    const enter = key === 'Enter' && (code === 'Enter' || code === 'NumpadEnter');

    if ((!digit && !enter) || (digit && ending) || (action !== 'down' && action !== 'up')) {
      return false;
    }

    if (action === 'down') {
      if (held.size > 0 || (enter && (digits < 4 || i !== events.length - 2))) {
        return false;
      }
      held.add(code);
      if (digit) digits += 1;
      ending = enter;
    } else if (!held.has(code)) {
      return false;
    } else {
      held.delete(code);
    }
  }

  return held.size === 0 && digits >= 4;
}
