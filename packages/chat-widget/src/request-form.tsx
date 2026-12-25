// The form that reaches the team: a message, or a request for an appointment (contracts Q276).

import type { ChatRequestInput, ChatRequestKind } from '@devresponse/voice-contracts';
import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { WORDS } from './words.ts';

/** What the form gives; the panel adds the ID. */
export type TeamRequest = Omit<ChatRequestInput, 'id'>;

const FIELD_MAX_CHARS = 200;

interface Props {
  kind: ChatRequestKind;
  words: (typeof WORDS)['en' | 'fr'];
  messageMaxChars: number;
  busy: boolean;
  problem: string | null;
  onKind(kind: ChatRequestKind): void;
  onSend(request: TeamRequest): void;
  onBack(): void;
  children: ComponentChildren;
}

export function RequestForm(props: Props) {
  const { kind, words, busy } = props;
  const first = useRef<HTMLInputElement>(null);
  const [reachable, setReachable] = useState(true);
  useEffect(() => first.current?.focus(), []);
  // The form is longer than the panel, so what is wrong may be out of view.
  const wrong = useRef<HTMLParagraphElement>(null);
  useEffect(() => wrong.current?.scrollIntoView({ block: 'nearest' }), [props.problem, reachable]);

  const send = (event: SubmitEvent): void => {
    event.preventDefault();
    const data = new FormData(event.currentTarget as HTMLFormElement);
    const field = (name: string): string => String(data.get(name) ?? '').trim();
    const optional = (name: string) => (field(name) === '' ? {} : { [name]: field(name) });
    const canReach = field('phone') !== '' || field('email') !== '';
    setReachable(canReach);
    if (!canReach || busy) return;
    props.onSend({
      kind,
      name: field('name'),
      text: field('text'),
      ...optional('phone'),
      ...optional('email'),
      ...(kind === 'appointment' ? { ...optional('service'), ...optional('preferred_time') } : {}),
    });
  };

  return (
    <form class="request" onSubmit={send}>
      <button type="button" class="link" onClick={props.onBack}>
        {words.back}
      </button>
      <fieldset class="kinds">
        <legend class="unseen">{words.contact}</legend>
        {(['message', 'appointment'] as const).map((one) => (
          <label key={one}>
            <input type="radio" name="kind" checked={kind === one} onChange={() => props.onKind(one)} />
            {words[one]}
          </label>
        ))}
      </fieldset>
      <label>
        {words.name}
        <input ref={first} name="name" autocomplete="name" required maxLength={FIELD_MAX_CHARS} />
      </label>
      <div class="pair">
        <label>
          {words.phone}
          <input name="phone" type="tel" autocomplete="tel" maxLength={FIELD_MAX_CHARS} aria-describedby="reach" />
        </label>
        <label>
          {words.email}
          <input name="email" type="email" autocomplete="email" maxLength={FIELD_MAX_CHARS} aria-describedby="reach" />
        </label>
      </div>
      <p
        id="reach"
        ref={reachable ? undefined : wrong}
        class={reachable ? 'notice' : 'wrong'}
        role={reachable ? undefined : 'alert'}
      >
        {words.reach}
      </p>
      {kind === 'appointment' && (
        <>
          <label>
            {words.service}
            <input name="service" maxLength={FIELD_MAX_CHARS} />
          </label>
          <label>
            {words.when}
            <input name="preferred_time" required maxLength={FIELD_MAX_CHARS} />
          </label>
        </>
      )}
      <label>
        {kind === 'appointment' ? words.note : words.text}
        <textarea name="text" rows={4} required={kind === 'message'} maxLength={props.messageMaxChars} />
      </label>
      {props.children}
      {props.problem !== null && (
        <p class="problem" role="alert" ref={wrong}>
          {props.problem}
        </p>
      )}
      <button type="submit" class="send" disabled={busy}>
        {words.submit}
      </button>
    </form>
  );
}
