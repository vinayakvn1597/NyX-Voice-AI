// STAGE 8 — VOICE. Speech is not text read aloud.
//
// A spoken answer must be (1) SHORT: nobody wants to listen to 400 words, (2) free of markup: a TTS voice reads
// "asterisk asterisk" or "pound pound" literally, (3) free of things that only exist on a screen: URLs, code,
// tables, emoji. The model is told this in the system prompt, and `toSpeech` cleans up whatever still slips through.
// The harness stays text-in/text-out; voice is a thin layer around it (see the README for the cascade).

export const VOICE_ADDENDUM = `
The user is TALKING to you and will HEAR your answer through a speaker. Answer in one to three short plain sentences.
No markdown, no lists, no tables, no code, no URLs, no emoji. Say numbers the way a person would say them.
If a long answer is truly needed, give the headline and offer to continue.`;

/** Make text safe and pleasant for a text-to-speech voice. */
export function toSpeech(text: string, maxChars = 600): string {
  let s = text
    .replace(/```[\s\S]*?```/g, " (code omitted) ")      // fenced code
    .replace(/`([^`]*)`/g, "$1")                           // inline code
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")                  // images
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")                // [label](url) → label
    .replace(/https?:\/\/\S+/g, " link ")                   // bare URLs
    .replace(/^\s{0,3}#{1,6}\s*/gm, "")                     // headings
    .replace(/^\s*[-*+•]\s+/gm, "")                         // bullets
    .replace(/^\s*\d+[.)]\s+/gm, "")                        // numbered lists
    .replace(/[*_~|>]+/g, " ")                              // emphasis, tables, quotes
    .replace(/\p{Extended_Pictographic}|️|‍/gu, "") // emoji
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f​-‏‪-‮⁠-⁩﻿]/g, "") // control/bidi
    .replace(/\s*\n+\s*/g, ". ")                            // line breaks become pauses
    .replace(/\s{2,}/g, " ")
    .replace(/([.!?])\s*\.(\s|$)/g, "$1$2")
    .trim();
  if (s.length > maxChars) {
    const cut = s.slice(0, maxChars);
    const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("? "), cut.lastIndexOf("! "));
    s = (end > maxChars * 0.5 ? cut.slice(0, end + 1) : cut.replace(/\s+\S*$/, "")) + " …and there is more on screen.";
  }
  return s;
}

/** Split into sentences so TTS can start on the first one while the rest is still being produced (stage 8b). */
export function splitSentences(text: string): string[] {
  // Split after . ! ? only when whitespace follows, so "3.5" and "e.g.x" stay whole.
  return text.split(/(?<=[.!?]["')\]]*)\s+/).map((t) => t.trim()).filter(Boolean);
}

/**
 * Turns a stream of text deltas into whole sentences, so TTS can start speaking sentence 1 while the model is
 * still writing sentence 2. A "sentence" ends at . ! ? followed by whitespace, which keeps "3.5" and "e.g.x" whole.
 * Fragments shorter than `minChars` (like the "1." of a list) are merged into the next sentence.
 */
export class SentenceChunker {
  private buf = "";
  constructor(private minChars = 12) {}
  push(delta: string): string[] {
    this.buf += delta;
    const out: string[] = [];
    const re = /[.!?]+["')\]]*\s+/g;
    let start = 0, m: RegExpExecArray | null;
    while ((m = re.exec(this.buf))) {
      const end = m.index + m[0].length;
      const sentence = this.buf.slice(start, end).trim();
      if (sentence.length >= this.minChars) { out.push(sentence); start = end; }
    }
    this.buf = this.buf.slice(start);
    return out;
  }
  /** Call when the stream ends: whatever is left is the last sentence. */
  flush(): string[] {
    const rest = this.buf.trim();
    this.buf = "";
    return rest ? [rest] : [];
  }
}
