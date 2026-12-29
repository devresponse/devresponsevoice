// FakeEmailService: the email channel's EmailService (domains/email.ts) over memory, for the tests of
// packages that send a contact mail through it, such as the inbox. It checks what the real service
// checks before it writes, keeps each organization's mails apart (`tx.orgId`), and answers a repeated
// reply with what the first one queued.

import type { OrgTransaction } from '../common.ts';
import {
  EMAIL_BODY_MAX_CHARS,
  EMAIL_SUBJECT_MAX_CHARS,
  type EmailQueued,
  type EmailSendInput,
  type EmailService,
} from '../domains/email.ts';
import { DomainError } from '../domains/errors.ts';

export interface FakeEmailSent extends EmailSendInput {
  orgId: string;
  queued: EmailQueued;
}

/**
 * Test controls: `sent`, `sentBy(orgId)`, `addThread`, `noMailbox`. Threads are known per organization;
 * a send to an unknown thread is `not_found`, and with `noMailbox(orgId)` every send there is a `conflict`.
 */
export class FakeEmailService implements EmailService {
  readonly #sent: FakeEmailSent[] = [];
  readonly #threads = new Map<string, Set<string>>();
  readonly #noMailbox = new Set<string>();
  #n = 0;

  async send(tx: OrgTransaction, input: EmailSendInput): Promise<EmailQueued> {
    const orgId = tx.orgId;
    if (input.replyId) {
      const first = this.#sent.find((one) => one.orgId === orgId && one.replyId === input.replyId);
      if (first !== undefined) return { ...first.queued };
    }
    const answering = input.threadId !== undefined && input.threadId !== null && input.to.trim() === '';
    if (!answering && !/^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/.test(input.to.trim())) {
      throw new DomainError('invalid_input', 'Give an email address, such as name@example.com.');
    }
    if (input.bodyText.trim() === '' || Array.from(input.bodyText).length > EMAIL_BODY_MAX_CHARS) {
      throw new DomainError('invalid_input', `Write a text of 1 to ${EMAIL_BODY_MAX_CHARS} characters.`);
    }
    if (Array.from(input.subject).length > EMAIL_SUBJECT_MAX_CHARS) {
      throw new DomainError('invalid_input', `Write a subject of at most ${EMAIL_SUBJECT_MAX_CHARS} characters.`);
    }
    if (this.#noMailbox.has(orgId)) {
      throw new DomainError('conflict', 'Add a mailbox that sends before writing to contacts by email.');
    }
    let threadId = input.threadId ?? null;
    if (threadId !== null && !(this.#threads.get(orgId)?.has(threadId) ?? false)) {
      throw new DomainError('not_found', 'No email thread with that ID.');
    }
    this.#n += 1;
    if (threadId === null) {
      threadId = `emt_fake${this.#n}`;
      this.addThread(orgId, threadId);
    }
    const messageId = `eml_fake${this.#n}`;
    const queued: EmailQueued = {
      messageId,
      threadId,
      messageIdHeader: `<${messageId}@fake.invalid>`,
      status: 'queued',
    };
    this.#sent.push({ ...input, orgId, queued });
    return { ...queued };
  }

  /** Test control: every mail queued, oldest first. */
  get sent(): FakeEmailSent[] {
    return this.#sent.map((one) => ({ ...one, queued: { ...one.queued } }));
  }

  /** Test control: the mails one organization queued, oldest first. */
  sentBy(orgId: string): FakeEmailSent[] {
    return this.sent.filter((one) => one.orgId === orgId);
  }

  /** Test control: a thread the organization has, which a send may answer. */
  addThread(orgId: string, threadId: string): void {
    const threads = this.#threads.get(orgId) ?? new Set<string>();
    threads.add(threadId);
    this.#threads.set(orgId, threads);
  }

  /** Test control: the organization has no mailbox that sends, so every send is refused. */
  noMailbox(orgId: string): void {
    this.#noMailbox.add(orgId);
  }
}
