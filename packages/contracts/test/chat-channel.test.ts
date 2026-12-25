// FakeChatChannel against the ChatChannelAdapter contract, and how a long text is cut (design 21.7).

import { describe, expect, it } from '@devresponse/voice-testing';
import { FakeChatChannel } from '../src/fakes/index.ts';
import { chatTextParts } from '../src/index.ts';
import { chatChannelContract } from '../src/suites/index.ts';

chatChannelContract('FakeChatChannel', {
  conversations: ['person_1', 'person_2'],
  create: () => {
    const subject = new FakeChatChannel({ maxTextChars: 200 });
    const { id } = subject.addAccount('key_1');
    return {
      subject,
      driver: {
        key: 'key_1',
        accountId: id,
        webhook: () => subject.webhookOf(id),
        written: (message) => subject.message(id, message),
        opened: (conversation) => subject.message(id, { conversation, opened: true }),
        photo: (conversation) => subject.message(id, { conversation }),
        delivered: (conversation) =>
          subject.sent.filter((one) => one.conversation === conversation).map((one) => one.text),
        block: (conversation) => subject.block(conversation),
        failNext: (kind) => subject.failNext(kind),
      },
    };
  },
});

describe('chatTextParts', () => {
  it('cuts at a paragraph, then a line, then a word, and only then inside one', () => {
    expect(chatTextParts('  one ', 10)).toEqual(['one']);
    expect(chatTextParts(' ', 10)).toEqual([]);
    expect(chatTextParts('one two\n\nthree four', 12)).toEqual(['one two', 'three four']);
    expect(chatTextParts('one two\nthree four', 12)).toEqual(['one two', 'three four']);
    expect(chatTextParts('a b c three four', 10)).toEqual(['a b c', 'three four']);
    expect(chatTextParts('abcdefghijkl', 5)).toEqual(['abcde', 'fghij', 'kl']);
  });

  it('never cuts one character in two', () => {
    expect(chatTextParts('abcd😀efgh', 5)).toEqual(['abcd', '😀efg', 'h']);
  });
});
