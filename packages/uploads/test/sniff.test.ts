// The first-bytes check (10.9 step 4; 7.7 "File checks") and the declared types (10.9 step 2), without
// a database: what each signature shows, text that isn't UTF-8, and the file name's extension.

import { describe, expect, it } from '@devresponse/voice-testing';
import { bytesShow, sniff } from '../src/sniff.ts';
import { declaredFileType, extensionAgrees, kindTakes, maxBytesOf } from '../src/types.ts';
import { FILES } from './helpers.ts';

const utf8 = new TextEncoder();

describe('sniff', () => {
  it('reads each signature at byte 0', () => {
    expect(sniff(FILES.pdf, false)).toBe('pdf');
    expect(sniff(FILES.docx, false)).toBe('zip');
    expect(sniff(FILES.ole, false)).toBe('ole');
    expect(sniff(FILES.wav, false)).toBe('wav');
    expect(sniff(FILES.mp3, false)).toBe('mp3');
    expect(sniff(FILES.txt, false)).toBe('text');
    expect(sniff(FILES.md, false)).toBe('text');
  });

  it('reads an MP3 without tags by its MPEG layer III frame header, and refuses other layers and reserved values', () => {
    expect(sniff(Uint8Array.from([0xff, 0xfb, 0x90, 0x64]), false)).toBe('mp3'); // MPEG-1 layer III
    expect(sniff(Uint8Array.from([0xff, 0xf3, 0x64, 0x00]), false)).toBe('mp3'); // MPEG-2 layer III
    expect(sniff(Uint8Array.from([0xff, 0xfd, 0x90, 0x64]), false)).toBe('unknown'); // layer II
    expect(sniff(Uint8Array.from([0xff, 0xfb, 0xf0, 0x64]), false)).toBe('unknown'); // bad bitrate
    expect(sniff(Uint8Array.from([0xff, 0xfb, 0x9c, 0x64]), false)).toBe('unknown'); // reserved rate
    expect(sniff(Uint8Array.from([0xff, 0xeb, 0x90, 0x64]), false)).toBe('unknown'); // reserved version
  });

  it("never looks past byte 0: a signature after anything else is unknown, the parser's to judge", () => {
    expect(sniff(Uint8Array.from([0x00, ...FILES.pdf]), false)).toBe('unknown');
    expect(sniff(Uint8Array.from([0x20, ...FILES.docx]), false)).toBe('unknown');
    expect(sniff(utf8.encode('RIFF\0\0\0\0AVI '), false)).toBe('unknown');
  });

  it('takes UTF-8 text with a BOM, tabs, form feeds and CRLF, and refuses NUL, other controls, UTF-16 and invalid UTF-8', () => {
    expect(sniff(Uint8Array.from([0xef, 0xbb, 0xbf, ...utf8.encode('Café\t1\r\n\f2')]), false)).toBe('text');
    expect(sniff(utf8.encode('Résumé — 日本語 🎉'), false)).toBe('text');
    expect(sniff(utf8.encode('a\u0000b'), false)).toBe('unknown');
    expect(sniff(utf8.encode('a\u001bb'), false)).toBe('unknown');
    expect(sniff(utf8.encode('a\u007fb'), false)).toBe('unknown');
    expect(sniff(Uint8Array.from([0xff, 0xfe, 0x61, 0x00]), false)).toBe('unknown');
    expect(sniff(Uint8Array.from([0x61, 0xc0, 0xaf]), false)).toBe('unknown'); // overlong
    expect(sniff(Uint8Array.from([0x61, 0xed, 0xa0, 0x80]), false)).toBe('unknown'); // surrogate
    expect(sniff(Uint8Array.from([0x61, 0xf5, 0x80, 0x80, 0x80]), false)).toBe('unknown');
    expect(sniff(new Uint8Array(0), false)).toBe('unknown');
  });

  it('allows a character cut where the read stopped only when the bytes are the start of a longer file', () => {
    const cut = utf8.encode('Price: 5 €').subarray(0, -1);
    expect(sniff(cut, true)).toBe('text');
    expect(sniff(cut, false)).toBe('unknown');
    expect(sniff(Uint8Array.from([0x61, 0xe2, 0x41]), true)).toBe('unknown');
  });

  it('matches each declared type only to its own bytes, and never accepts an OLE file', () => {
    expect(bytesShow('pdf', 'pdf')).toBe(true);
    expect(bytesShow('docx', 'zip')).toBe(true);
    expect(bytesShow('docx', 'ole')).toBe(false);
    expect(bytesShow('txt', 'text')).toBe(true);
    expect(bytesShow('md', 'text')).toBe(true);
    expect(bytesShow('txt', 'pdf')).toBe(false);
    expect(bytesShow('wav', 'mp3')).toBe(false);
    expect(bytesShow('mp3', 'mp3')).toBe(true);
    for (const type of ['pdf', 'docx', 'txt', 'md', 'wav', 'mp3'] as const) expect(bytesShow(type, 'ole')).toBe(false);
  });
});

describe('declared types (10.9 step 2)', () => {
  it("takes each kind's types by content type, with the names browsers use, ignoring case and parameters", () => {
    expect(declaredFileType('application/pdf')).toBe('pdf');
    expect(declaredFileType('TEXT/PLAIN; charset=utf-8')).toBe('txt');
    expect(declaredFileType('audio/x-wav')).toBe('wav');
    expect(declaredFileType('audio/mp3')).toBe('mp3');
    expect(declaredFileType('application/msword')).toBeNull();
    expect(declaredFileType('application/vnd.ms-word.document.macroEnabled.12')).toBeNull();
    expect(declaredFileType('constructor')).toBeNull();
    expect(kindTakes('greeting', 'wav')).toBe(true);
    expect(kindTakes('greeting', 'pdf')).toBe(false);
    expect(kindTakes('knowledge_document', 'mp3')).toBe(false);
    expect(maxBytesOf('greeting')).toBe(5_000_000);
    expect(maxBytesOf('knowledge_document')).toBe(25_000_000);
  });

  it("refuses a file name whose extension names another type; a name without one, or with one Voice doesn't know, agrees", () => {
    expect(extensionAgrees('Menu.pdf', 'pdf')).toBe(true);
    expect(extensionAgrees('MENU.PDF', 'pdf')).toBe(true);
    expect(extensionAgrees('Menu.pdf', 'txt')).toBe(false);
    expect(extensionAgrees('Notes.md', 'txt')).toBe(true);
    expect(extensionAgrees('Hello.wav', 'mp3')).toBe(false);
    expect(extensionAgrees('Greeting', 'wav')).toBe(true);
    expect(extensionAgrees('.profile', 'txt')).toBe(true);
    expect(extensionAgrees('Menu v2.final', 'pdf')).toBe(true);
  });
});
