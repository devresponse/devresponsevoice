// The conversation as the panel shows it. The server's messages are the truth, in the order of their
// `seq`; a line without one is the panel's own, shown until the server's copy of it arrives.

import type { ChatPublicMessage, ChatRequestKind, ChatSource } from '@devresponse/voice-contracts';

export interface Line {
  /** Stays the same when the server's copy replaces the panel's own, so the page doesn't redraw it. */
  key: string;
  /** The server's ID; null until it is known. */
  id: string | null;
  seq: number | null;
  sender: 'visitor' | 'agent' | 'staff';
  text: string;
  sources: ChatSource[];
  answeredBy: ChatPublicMessage['answered_by'];
  helpful: boolean | null;
  /** The form to offer below an answer. */
  offer: ChatRequestKind | null;
}

export const asked = (key: string, text: string): Line => ({ ...EMPTY, key, sender: 'visitor', text });
export const answered = (id: string): Line => ({ ...EMPTY, key: id, id });

const EMPTY: Omit<Line, 'key'> = {
  id: null,
  seq: null,
  sender: 'agent',
  text: '',
  sources: [],
  answeredBy: null,
  helpful: null,
  offer: null,
};

export const lastSeq = (lines: readonly Line[]): number => Math.max(0, ...lines.map((line) => line.seq ?? 0));

/** The lines with the server's messages in them, each once; the panel's own that it doesn't have yet stay last. */
export function merge(lines: readonly Line[], messages: readonly ChatPublicMessage[]): Line[] {
  const own = lines.filter((line) => line.seq === null);
  const known = new Map(lines.flatMap((line) => (line.seq === null ? [] : [[line.seq, line] as const])));
  for (const message of messages) {
    const at = own.findIndex((line) =>
      line.id === null
        ? line.sender === message.sender && line.text.trim() === message.text.trim()
        : line.id === message.id,
    );
    const shown = at === -1 ? known.get(message.seq) : own.splice(at, 1)[0];
    known.set(message.seq, {
      key: shown?.key ?? message.id,
      id: message.id,
      seq: message.seq,
      sender: message.sender,
      text: message.text,
      sources: message.sources,
      answeredBy: message.answered_by,
      helpful: message.helpful,
      offer: shown?.offer ?? null,
    });
  }
  return [...[...known.values()].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0)), ...own];
}

/** Whether the server has the visitor's line `key`. */
export const isStored = (lines: readonly Line[], key: string): boolean =>
  lines.some((line) => line.key === key && line.seq !== null);

/** The team's replies after `seen`, the last message the visitor had in front of them. */
export const unread = (lines: readonly Line[], seen: number): number =>
  lines.filter((line) => line.sender === 'staff' && (line.seq ?? 0) > seen).length;
