import type { Detection, Owner, SpeakerRole } from './types.js';

/**
 * When the audio gives no speaker role (simulator, phone mic, older hosts),
 * the grammar usually does:
 *   "are you still long SOL?"  - addressed to the wearer, so the other person
 *   "I'll trim half my SOL"    - first-person intent; treated as the wearer's,
 *                                and still needs a tap before anything happens.
 * Known roles from the G2 always win.
 */
export function resolveSpeaker(d: Detection, raw: SpeakerRole): SpeakerRole {
  if (raw !== 'unknown') return raw;
  switch (d.kind) {
    case 'position_question':
      return 'other';
    case 'call':
    case 'manage':
    case 'desk':
      return 'self';
    case 'followup':
      return REQUEST_RE.test(d.text.toLowerCase()) ? 'other' : 'unknown';
    default:
      return 'unknown';
  }
}

/** "can you send me", "intro me to", "please share" - someone asking the listener. */
const REQUEST_RE = /\b(can|could|would|will) (you|u)\b|\bplease\b|\b(send|intro|introduce|forward|ping|email|share) (me|us)\b/;
const FIRST_PERSON_COMMIT_RE = /\b(i'll|i will|i'm going to|im going to|let me|we'll|we will|i can)\b/;

/**
 * Who owes a follow-up. A request ("can you send me the deck?") is owed by
 * the listener; a commitment ("I'll send you the deck") by the speaker.
 */
export function followupOwner(text: string, speaker: SpeakerRole): Owner {
  const lower = text.toLowerCase();
  const request = REQUEST_RE.test(lower);
  const commit = FIRST_PERSON_COMMIT_RE.test(lower);
  if (speaker === 'self') return commit || !request ? 'you' : 'them';
  if (speaker === 'other') return request && !commit ? 'you' : 'them';
  // Unknown speaker: a request is almost always addressed to the wearer.
  if (request && !commit) return 'you';
  return 'unknown';
}
