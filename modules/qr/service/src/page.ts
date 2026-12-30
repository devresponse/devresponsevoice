// The page a scan shows when nothing opens (design 22.2): plain HTML in the visitor's language,
// with no script and nothing loaded from elsewhere.

import type { QrLanguage } from '@devresponse/voice-contracts';

/** Why nothing opens: the code leads nowhere, too many scans, or the server can't look it up now. */
export type PageKind = 'gone' | 'busy' | 'down';

const WORDS: Record<QrLanguage, Record<PageKind, [string, string]>> = {
  en: {
    gone: [
      'This QR code isn’t in use',
      'The business that printed it may have switched it off. Ask them for the new address.',
    ],
    busy: ['Too many scans', 'Wait a few minutes and scan the code again.'],
    down: ['This page can’t open right now', 'Wait a minute and scan the code again.'],
  },
  es: {
    gone: [
      'Este código QR no está en uso',
      'Es posible que el negocio que lo imprimió lo haya desactivado. Pídele la nueva dirección.',
    ],
    busy: ['Demasiados escaneos', 'Espera unos minutos y vuelve a escanear el código.'],
    down: ['Esta página no se puede abrir ahora', 'Espera un minuto y vuelve a escanear el código.'],
  },
  fr: {
    gone: [
      'Ce code QR n’est pas utilisé',
      'L’entreprise qui l’a imprimé l’a peut-être désactivé. Demandez-lui la nouvelle adresse.',
    ],
    busy: ['Trop de scans', 'Attendez quelques minutes, puis scannez de nouveau le code.'],
    down: ['Cette page ne peut pas s’ouvrir pour le moment', 'Attendez une minute, puis scannez de nouveau le code.'],
  },
  hi: {
    gone: ['यह QR कोड उपयोग में नहीं है', 'जिस व्यवसाय ने इसे छापा है, उसने शायद इसे बंद कर दिया है। उनसे नया पता पूछें।'],
    busy: ['बहुत अधिक स्कैन', 'कुछ मिनट रुकें और कोड को फिर से स्कैन करें।'],
    down: ['यह पेज अभी नहीं खुल सकता', 'एक मिनट रुकें और कोड को फिर से स्कैन करें।'],
  },
  ja: {
    gone: [
      'このQRコードは使われていません',
      '印刷したお店が無効にした可能性があります。新しいアドレスをお店にお問い合わせください。',
    ],
    busy: ['スキャンが多すぎます', '数分待ってから、もう一度コードをスキャンしてください。'],
    down: ['現在このページを開けません', '1分ほど待ってから、もう一度コードをスキャンしてください。'],
  },
  pt: {
    gone: ['Este código QR não está em uso', 'O negócio que o imprimiu pode tê-lo desativado. Peça o novo endereço.'],
    busy: ['Leituras demais', 'Aguarde alguns minutos e leia o código novamente.'],
    down: ['Esta página não pode ser aberta agora', 'Aguarde um minuto e leia o código novamente.'],
  },
  uk: {
    gone: [
      'Цей QR-код не використовується',
      'Можливо, компанія, яка його надрукувала, вимкнула його. Запитайте в неї нову адресу.',
    ],
    busy: ['Забагато сканувань', 'Зачекайте кілька хвилин і відскануйте код ще раз.'],
    down: ['Зараз цю сторінку не вдається відкрити', 'Зачекайте хвилину й відскануйте код ще раз.'],
  },
  zh: {
    gone: ['此二维码未在使用', '印制它的商家可能已将其停用。请向商家询问新的地址。'],
    busy: ['扫描次数过多', '请等待几分钟，然后重新扫描二维码。'],
    down: ['此页面暂时无法打开', '请等待一分钟，然后重新扫描二维码。'],
  },
};

/** The first language of `Accept-Language` the page has, in the order given: browsers put the preferred first. */
export function pageLanguage(header: string | undefined): QrLanguage {
  for (const part of (header ?? '').slice(0, 500).split(',')) {
    const language = part.trim().slice(0, 2).toLowerCase();
    if (Object.hasOwn(WORDS, language)) return language as QrLanguage;
  }
  return 'en';
}

export function qrPage(kind: PageKind, header: string | undefined): string {
  const language = pageLanguage(header);
  const [title, text] = WORDS[language][kind];
  return `<!doctype html>
<html lang="${language}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${title}</title>
<style>
body{margin:0;min-height:100vh;display:grid;place-content:center;padding:24px;box-sizing:border-box;font:16px/1.5 system-ui,sans-serif;background:#fff;color:#111;text-align:center}
main{max-width:26rem}h1{font-size:1.5rem;line-height:1.25;margin:0 0 .5rem}p{margin:0;color:#444}
@media (prefers-color-scheme:dark){body{background:#111;color:#fff}p{color:#ccc}}
</style>
</head>
<body><main><h1>${title}</h1><p>${text}</p></main></body>
</html>
`;
}

/** Headers of the pages: nothing runs, nothing is loaded and no site frames them. */
export const PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
  'x-content-type-options': 'nosniff',
  vary: 'accept-language',
} as const;
