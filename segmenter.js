// Turns the rolling caption text from Live Captions into finished segments.
//
// Live Captions shows a scrolling buffer: old text drops off the top, the
// newest sentence keeps growing (and gets revised) at the bottom. A sentence
// counts as finished once a newer sentence starts after it, or once the text
// has stopped changing for `idleMs` (the speaker paused).

const SENTENCE_RE = /[^.!?。！？…]+(?:[.!?。！？…]+["'”’)\]]*|$)/gu;

function splitSentences(text) {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (!flat) return [];
  return (flat.match(SENTENCE_RE) || []).map((s) => s.trim()).filter(Boolean);
}

// Live Captions often re-cases or re-punctuates recent text; compare on letters only.
function norm(s) {
  return s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function words(s) {
  return s.split(/\s+/).filter(Boolean);
}

class Segmenter {
  constructor({ onSegment, onPartial, idleMs = 1200, maxChars = 220 }) {
    this.onSegment = onSegment;
    this.onPartial = onPartial || (() => {});
    this.idleMs = idleMs;
    this.maxChars = maxChars;
    this.committed = []; // normalized keys of finished sentences, newest last
    this.committedSet = new Set();
    this.partialCommit = null; // { key, wordCount } of a trailing fragment we already sent
    this.timer = null;
    this.lastSentences = [];
    this.primed = false;
  }

  _remember(key) {
    this.committed.push(key);
    this.committedSet.add(key);
    if (this.committed.length > 300) this.committedSet.delete(this.committed.shift());
  }

  _emit(sentence) {
    const key = norm(sentence);
    if (!key || this.committedSet.has(key)) return;

    // This sentence may continue a fragment we already sent during a pause.
    const pc = this.partialCommit;
    if (pc && key.startsWith(pc.key)) {
      this.partialCommit = null;
      this._remember(key);
      const rest = words(sentence).slice(pc.wordCount).join(' ');
      if (norm(rest)) this.onSegment(rest);
      return;
    }
    this.partialCommit = null;
    this._remember(key);
    this.onSegment(sentence);
  }

  update(text) {
    clearTimeout(this.timer);
    const sentences = splitSentences(text);
    this.lastSentences = sentences;
    if (!sentences.length) {
      this.onPartial('');
      return;
    }

    // First text we see: whatever is already on screen is history, don't translate it.
    if (!this.primed) {
      this.primed = true;
      sentences.slice(0, -1).forEach((s) => this._remember(norm(s)));
    }

    // Find where we left off: the newest sentence we already handled.
    let start = 0;
    for (let i = sentences.length - 2; i >= 0; i--) {
      const key = norm(sentences[i]);
      if (this.committedSet.has(key)) { start = i + 1; break; }
    }
    for (let i = start; i < sentences.length - 1; i++) this._emit(sentences[i]);

    const tail = sentences[sentences.length - 1];
    const pc = this.partialCommit;
    const tailKey = norm(tail);
    const alreadySent = this.committedSet.has(tailKey) || (pc && pc.key === tailKey);

    // Long run-on speech without punctuation: send it rather than wait forever.
    if (!alreadySent && tail.length > this.maxChars) {
      this._commitPartial(tail);
      return;
    }
    this.onPartial(alreadySent ? '' : this._unsentPart(tail));
    if (!alreadySent) {
      this.timer = setTimeout(() => this._commitPartial(tail), this.idleMs);
    }
  }

  _unsentPart(tail) {
    const pc = this.partialCommit;
    if (pc && norm(tail).startsWith(pc.key)) return words(tail).slice(pc.wordCount).join(' ');
    return tail;
  }

  // Send the trailing sentence/fragment now, remembering it so a later
  // continuation only sends the new words.
  _commitPartial(tail) {
    const key = norm(tail);
    if (!key) return;
    const pc = this.partialCommit;
    let piece = tail;
    if (pc && key.startsWith(pc.key)) {
      piece = words(tail).slice(pc.wordCount).join(' ');
      if (!norm(piece)) return;
    } else if (this.committedSet.has(key)) {
      return;
    }
    this.partialCommit = { key, wordCount: words(tail).length };
    this.onPartial('');
    this.onSegment(piece);
  }

  stop() {
    clearTimeout(this.timer);
  }
}

module.exports = { Segmenter, splitSentences, norm };
