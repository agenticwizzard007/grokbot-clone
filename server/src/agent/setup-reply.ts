/** The obsolete interview refusal must never become an active Bot's answer. */
export const isSetupRefusal = (text: string) => /i['\u2019]m\s+still\s+being\s+set\s+up\s*[.!]?\s*tap\s+skip\s+setup/i.test(text);
/** Partial text that could still become the setup refusal: a live preview holds it back. */
export const mayBeSetupRefusal = (text: string) => {
  const start = text.trimStart().slice(0, 60).toLowerCase().replace(/\u2019/g, "'").replace(/\s+/g, ' ');
  const phrase = "i'm still being set up";
  return start.length < phrase.length ? phrase.startsWith(start) : start.startsWith(phrase);
};

export function messageText(item: any): string {
  if (item?.role !== 'assistant' && item?.type !== 'message') return '';
  return typeof item.content === 'string' ? item.content : (item.content ?? []).map((part: any) => part.text ?? '').join('');
}

/** Change model context only. Original transcript and operational history stay intact. */
export const operationalHistory = (history: any[]) => history.filter(item => item.role !== 'assistant' || !isSetupRefusal(messageText(item)));
