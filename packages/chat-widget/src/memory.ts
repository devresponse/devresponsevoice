// What the browser keeps of a chat, on our own origin. It can refuse storage inside another site's page;
// the chat then lasts as long as the page.

import type { ChatSession } from '@devresponse/voice-contracts';

export class Memory {
  readonly #name: string;
  constructor(key: string) {
    this.#name = `voice-chat:${key}`;
  }

  session(): ChatSession | null {
    try {
      const saved = JSON.parse(localStorage.getItem(this.#name) ?? 'null') as ChatSession | null;
      return saved !== null && new Date(saved.expires_at) > new Date() ? saved : null;
    } catch {
      return null;
    }
  }

  keep(session: ChatSession | null): void {
    try {
      if (session === null) {
        localStorage.removeItem(this.#name);
        localStorage.removeItem(`${this.#name}:seen`);
      } else {
        localStorage.setItem(this.#name, JSON.stringify(session));
      }
    } catch {}
  }

  /** The `seq` of the last message the visitor had in front of them. */
  seen(): number {
    try {
      return Number(localStorage.getItem(`${this.#name}:seen`)) || 0;
    } catch {
      return 0;
    }
  }

  see(seq: number): void {
    try {
      localStorage.setItem(`${this.#name}:seen`, String(seq));
    } catch {}
  }
}
