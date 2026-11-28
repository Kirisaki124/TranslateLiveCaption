// Feeds a simulated Live Captions stream into the segmenter and checks the output.
const assert = require('assert');
const { Segmenter } = require('./segmenter');

const out = [];
const seg = new Segmenter({ onSegment: (s) => out.push(s), idleMs: 50 });

const frames = [
  'Welcome',                                    // first frame: primes, nothing old to skip
  'Welcome to the',
  'Welcome to the show. Today we',
  'Welcome to the show. Today we are talking',
  'welcome to the show. Today we are talking about weather. It',   // re-cased old line
  'Today we are talking about weather. It is cold',               // old line scrolled off
];
for (const f of frames) seg.update(f);

setTimeout(() => {
  // Pause: trailing fragment is sent. Then speech continues the same sentence.
  seg.update('Today we are talking about weather. It is cold outside. Bye');
  setTimeout(() => {
    seg.stop();
    console.log(out);
    assert.deepStrictEqual(out, [
      'Welcome to the show.',
      'Today we are talking about weather.',
      'It is cold',
      'outside.',
      'Bye',
    ]);
    console.log('segmenter OK');
  }, 120);
}, 120);
