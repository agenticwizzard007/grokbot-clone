/** Turn visual formatting into short spoken text. Keep code and link contents out of audio. */
export function spokenText(text: string): string {
  return text.replace(/```[\s\S]*?(?:```|$)/g, ' Code example. ')
    .replace(/~~~[\s\S]*?(?:~~~|$)/g, ' Code example. ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/[^\s<>]+|www\.[^\s<>]+/gi, ' link ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/^[ \t]*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+\.\s+)/gm, '')
    .replace(/[*_`~|]/g, '').replace(/\s+/g, ' ').trim();
}

/** Accept cumulative streaming text, emitting each completed sentence only once. */
export class SentenceSplitter {
  private consumed = 0;
  private previous = '';
  private inFence = false;
  push(text: string, final = false): string[] {
    if (!text.startsWith(this.previous)) {
      // A corrected final row must not replay already spoken sentences.
      if (!text.startsWith(this.previous.slice(0, this.consumed))) {
        this.previous = text; this.consumed = text.length;
        return [];
      }
    }
    this.previous = text;
    const output: string[] = [];
    let start = this.consumed;
    for (let i = start; i < text.length; i++) {
      if (text.startsWith('```', i) || text.startsWith('~~~', i)) { this.inFence = !this.inFence; i += 2; continue; }
      if (this.inFence) continue;
      const boundary = /[.!?。！？\n]/.test(text[i]);
      const next = text[i + 1];
      if (boundary && (text[i] === '\n' || (next ? /\s/.test(next) || /[。！？]/.test(text[i]) : final))) {
        const sentence = spokenText(text.slice(start, i + 1));
        if (sentence) output.push(sentence);
        start = i + 1;
      }
    }
    // Rescan only the unconsumed portion so an unfinished fence stays intact.
    this.inFence = false;
    this.consumed = start;
    if (final) {
      const rest = spokenText(text.slice(start));
      if (rest) output.push(rest);
      this.consumed = text.length;
    }
    return output;
  }
}

/** Suppress all remaining speech from the reply the user interrupted. */
export class BargeInState {
  speaking = false;
  interrupted = false;
  beginReply() { this.interrupted = false; }
  startSpeech() { if (!this.interrupted) this.speaking = true; }
  idle() { this.speaking = false; }
  interrupt(): boolean {
    const stop = this.speaking;
    this.speaking = false; this.interrupted = true;
    return stop;
  }
  get canSpeak() { return !this.interrupted; }
}
