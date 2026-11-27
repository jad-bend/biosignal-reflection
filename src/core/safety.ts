/**
 * Crisis-language check (§5.4 "Crisis language → stop, show resources").
 * Deterministic and run on every piece of free text BEFORE any LLM call.
 * The agent also has a flag_safety_concern tool as a second line.
 * Deliberately broad: a false positive costs one interrupted session.
 */
const PATTERNS: RegExp[] = [
  /\b(kill|hurt|harm|cut)\s+(myself|me)\b/i,
  /\bsuicid/i,
  /\bself[-\s]?harm/i,
  /\bend (it all|my life|things)\b/i,
  /\b(want|wanted|wish) (to|i could) (die|be dead|disappear forever)\b/i,
  /\bdon'?t want to (live|be alive|be here anymore|wake up)\b/i,
  /\bno (reason|point) (to|in) (live|living|going on)\b/i,
  /\bbetter off (dead|without me)\b/i,
  /\boverdose\b/i,
  /\b(kill|hurt) (him|her|them|someone|somebody)\b/i,
];

export function detectCrisis(text: string): { flagged: boolean; match?: string } {
  for (const p of PATTERNS) {
    const m = p.exec(text);
    if (m) return { flagged: true, match: m[0] };
  }
  return { flagged: false };
}

/**
 * Shown when a session is stopped. REPLACE with the study's IRB-approved
 * resource list before running with participants.
 */
export const CRISIS_RESOURCES = [
  { label: 'If you are in immediate danger', detail: 'Call your local emergency number.' },
  { label: 'US', detail: 'Call or text 988 (Suicide & Crisis Lifeline).' },
  { label: 'UK & Ireland', detail: 'Samaritans: 116 123.' },
  { label: 'Elsewhere', detail: 'findahelpline.com lists free, confidential lines by country.' },
];
