/**
 * Emotion words in what the person writes, to steer the guide toward more, and more specific, words for what they felt
 * (prompts v0.8). This steers the conversation only; it is not the study's vocabulary measure (to be added later, after
 * Vine et al. 2020 and the LEAS levels).
 *
 * Families follow the Geneva Emotion Wheel 2.0 (Scherer et al. 2013), plus a few common film reactions it lacks
 * (gew: false). Within a family, the first words are the specific ones offered as options; broad words come last.
 * level: 'vague' = not a named emotion ("weird", "bad", "intense"); 'basic' = a broad emotion ("sad", "scared");
 * 'specific' = the rest. `near` lists neighbouring families, for "closer to X or Y?" (Vedernikova et al. 2021).
 */
import type { SessionRecord } from './session';
import { agentTurns } from './session';

export interface EmotionFamily { key: string; gew: boolean; words: string[]; near: string[] }

export const FAMILIES: EmotionFamily[] = [
  { key: 'interest', gew: true, words: ['intrigued', 'curious', 'gripped', 'fascinated', 'absorbed', 'hooked', 'curiosity', 'interested'], near: ['surprise', 'tension'] },
  { key: 'amusement', gew: true, words: ['amused', 'tickled', 'entertained', 'playful', 'amusement'], near: ['joy', 'contempt'] },
  { key: 'pride', gew: true, words: ['proud', 'pride'], near: ['admiration', 'joy'] },
  { key: 'joy', gew: true, words: ['elated', 'delighted', 'uplifted', 'cheerful', 'thrilled', 'joyful', 'excited', 'excitement', 'joy', 'glad', 'happiness', 'happy'], near: ['relief', 'amusement'] },
  { key: 'pleasure', gew: true, words: ['enjoyment', 'pleased', 'enjoyed', 'enjoying', 'pleasure'], near: ['contentment', 'joy'] },
  { key: 'contentment', gew: true, words: ['at ease', 'peaceful', 'serene', 'relaxed', 'satisfied', 'satisfaction', 'contented', 'comfortable', 'calm'], near: ['relief', 'boredom'] },
  { key: 'love', gew: true, words: ['tenderness', 'affection', 'tender', 'fond', 'warmth', 'love', 'loving'], near: ['compassion', 'nostalgia'] },
  { key: 'admiration', gew: true, words: ['impressed', 'inspired', 'admiration', 'admired', 'respect'], near: ['awe', 'pride'] },
  { key: 'relief', gew: true, words: ['relieved', 'relief'], near: ['joy', 'contentment'] },
  { key: 'compassion', gew: true, words: ['moved', 'touched', 'sympathy', 'sympathetic', 'empathy', 'pity', 'felt for', 'sorry for', 'compassion'], near: ['sadness', 'love'] },
  { key: 'sadness', gew: true, words: ['heartbroken', 'wistful', 'lonely', 'grief', 'melancholy', 'devastated', 'hopeless', 'despair', 'crushed', 'gloomy', 'heavy-hearted', 'sorrow', 'loneliness', 'heartbreaking', 'depressed', 'sadness', 'sad', 'unhappy'], near: ['compassion', 'disappointment'] },
  { key: 'guilt', gew: true, words: ['guilty', 'guilt'], near: ['shame', 'regret'] },
  { key: 'regret', gew: true, words: ['remorse', 'regretful', 'regret'], near: ['guilt', 'disappointment'] },
  { key: 'shame', gew: true, words: ['embarrassed', 'mortified', 'humiliated', 'ashamed', 'awkward', 'cringe', 'cringed', 'embarrassment', 'shame'], near: ['guilt', 'disgust'] },
  { key: 'disappointment', gew: true, words: ['let down', 'deflated', 'disappointed', 'disappointment'], near: ['sadness', 'anger'] },
  { key: 'fear', gew: true, words: ['dread', 'uneasy', 'unease', 'dreading', 'dreaded', 'horrified', 'terrified', 'frightened', 'panicked', 'alarmed', 'creeped out', 'horror', 'terror', 'panic', 'afraid', 'scared', 'fear'], near: ['tension', 'surprise'] },
  { key: 'disgust', gew: true, words: ['repulsed', 'revolted', 'sickened', 'grossed out', 'nauseous', 'disgusted', 'disgust', 'gross'], near: ['contempt', 'anger'] },
  { key: 'contempt', gew: true, words: ['scorn', 'disdain', 'contempt'], near: ['disgust', 'anger'] },
  { key: 'hate', gew: true, words: ['loathing', 'despise', 'hatred', 'hate'], near: ['anger', 'contempt'] },
  { key: 'anger', gew: true, words: ['frustrated', 'indignant', 'irritated', 'annoyed', 'resentful', 'furious', 'outraged', 'bitter', 'frustration', 'rage', 'anger', 'angry', 'mad'], near: ['disappointment', 'disgust'] },
  // not in the GEW: common reactions to films
  { key: 'tension', gew: false, words: ['on edge', 'apprehensive', 'suspenseful', 'suspense', 'anxious', 'nervous', 'restless', 'jittery', 'keyed up', 'concerned', 'worried', 'anxiety', 'tense', 'tension', 'stressed', 'worry', 'concern'], near: ['fear', 'interest'] },
  { key: 'surprise', gew: false, words: ['startled', 'stunned', 'shocked', 'caught off guard', 'astonished', 'surprised', 'shock', 'surprise'], near: ['fear', 'interest'] },
  { key: 'hope', gew: false, words: ['hopeful', 'optimistic', 'hoping', 'hope'], near: ['disappointment', 'joy'] },
  { key: 'awe', gew: false, words: ['in awe', 'awestruck', 'amazed', 'awe'], near: ['admiration', 'surprise'] },
  { key: 'nostalgia', gew: false, words: ['nostalgic', 'longing', 'yearning', 'nostalgia'], near: ['sadness', 'love'] },
  { key: 'confusion', gew: false, words: ['puzzled', 'bewildered', 'disoriented', 'confused', 'confusion'], near: ['interest', 'boredom'] },
  { key: 'boredom', gew: false, words: ['bored', 'detached', 'numb', 'indifferent', 'uninterested', 'boredom', 'zoned out'], near: ['contentment', 'confusion'] },
];

const BASIC = new Set(['happy', 'happiness', 'glad', 'joy', 'sad', 'sadness', 'unhappy', 'scared', 'afraid', 'fear', 'angry', 'anger', 'mad', 'calm', 'love', 'interested', 'excited', 'surprised', 'surprise', 'worried', 'stressed', 'nervous', 'tense']);
/** Undifferentiated words (LEAS level 2): a feeling is there, but not which one. */
export const VAGUE = ['uncomfortable', 'overwhelmed', 'sinking', 'heavy', 'painful', 'emotional', 'intense', 'upset', 'weird', 'strange', 'awful', 'terrible', 'horrible', 'bad', 'good', 'fine', 'okay', 'ok', 'nice', 'great', 'meh'];

/** Other forms of one word, counted as that word (so "worry" after "worried" is not a new word). */
const FORMS: Record<string, string> = {
  worry: 'worried', hope: 'hopeful', hoping: 'hopeful', unease: 'uneasy', dreading: 'dread', dreaded: 'dread', suspenseful: 'suspense', concern: 'concerned', anxiety: 'anxious', tension: 'tense', sadness: 'sad', anger: 'angry', happiness: 'happy',
  joy: 'joyful', excitement: 'excited', curiosity: 'curious', loneliness: 'lonely', heartbreaking: 'heartbroken', guilt: 'guilty',
  shame: 'ashamed', embarrassment: 'embarrassed', cringed: 'cringe', disgust: 'disgusted', frustration: 'frustrated', hatred: 'hate',
  horror: 'horrified', terror: 'terrified', panic: 'panicked', surprise: 'surprised', shock: 'shocked', nostalgia: 'nostalgic',
  confusion: 'confused', boredom: 'bored', regret: 'regretful', satisfaction: 'satisfied', disappointment: 'disappointed',
  enjoyment: 'enjoyed', enjoying: 'enjoyed', admiration: 'admired', sympathy: 'sympathetic', pride: 'proud', relief: 'relieved',
  amusement: 'amused', tenderness: 'tender', loving: 'love', awe: 'in awe', awestruck: 'in awe', fear: 'afraid',
};
/** "not scared", "more worry than fear", "wasn't sad": a negated or set-aside word is not a feeling they named. */
const NEGATED = /(?:\bnot|\bno|\bnever|\bwithout|\bthan|n't|\bnor)\s+(?:[a-z'-]+\s+){0,2}$/;

export type EmotionLevel = 'vague' | 'basic' | 'specific';
export interface EmotionWord { word: string; family: string | null; level: EmotionLevel }

const ENTRIES: Array<{ word: string; family: string | null; level: EmotionLevel; re: RegExp }> = [
  ...FAMILIES.flatMap((f) => f.words.map((w) => ({ word: w, family: f.key, level: (BASIC.has(w) ? 'basic' : 'specific') as EmotionLevel }))),
  ...VAGUE.map((w) => ({ word: w, family: null, level: 'vague' as EmotionLevel })),
].map((e) => ({ ...e, re: new RegExp(`(?<![a-z])${e.word.replace(/[-\s]+/g, '[-\\s]+')}(?![a-z])`, 'i') }));

const familyOf = (key: string | null) => FAMILIES.find((f) => f.key === key);

/**
 * Emotion words in a text, in the order they appear, each once (other forms count as one word: FORMS). A longer phrase
 * hides the words inside it; negated or set-aside words ("not scared", "more than fear") are left out.
 */
export function emotionWordsIn(text: string): EmotionWord[] {
  const t = text.toLowerCase().replace(/[’']/g, "'");
  const hits: Array<EmotionWord & { at: number; end: number }> = [];
  for (const e of ENTRIES) {
    const re = new RegExp(e.re.source, 'gi');
    for (let m = re.exec(t); m; m = re.exec(t)) {
      if (NEGATED.test(t.slice(Math.max(0, m.index - 40), m.index))) continue;
      hits.push({ word: e.word, family: e.family, level: e.level, at: m.index, end: m.index + m[0].length });
      break;
    }
  }
  const kept = hits.filter((h) => !hits.some((o) => o !== h && o.at <= h.at && o.end >= h.end && o.end - o.at > h.end - h.at));
  const out: EmotionWord[] = [];
  for (const h of kept.sort((a, b) => a.at - b.at)) {
    const word = FORMS[h.word] ?? h.word;
    if (out.some((w) => w.word === word)) continue;
    out.push({ word, family: h.family, level: BASIC.has(h.word) || BASIC.has(word) ? 'basic' : h.level });
  }
  return out;
}

export interface EmotionHistory {
  /** words the person used before the guide did (their own), in order */
  own: EmotionWord[];
  /** words they used only after the guide had used or offered them */
  adopted: EmotionWord[];
}

/** The person's emotion words so far (the note with their sketch, then their chat messages). */
export function emotionHistory(s: SessionRecord): EmotionHistory {
  const own: EmotionWord[] = [];
  const adopted: EmotionWord[] = [];
  const seen = new Set<string>();
  const guideSaid = new Set<string>();
  const add = (w: EmotionWord) => {
    if (seen.has(w.word)) return;
    seen.add(w.word);
    (guideSaid.has(w.word) ? adopted : own).push(w);
  };
  for (const w of emotionWordsIn(s.sketch_note ?? '')) add(w);
  for (const t of s.turns) {
    if (t.role === 'agent' && t.text) for (const w of emotionWordsIn(t.text)) guideSaid.add(w.word);
    if (t.role === 'user' && !t.ready_signal && t.text) for (const w of emotionWordsIn(t.text)) add(w);
  }
  return { own, adopted };
}

export type RefineAngle = 'kind' | 'options' | 'cause' | 'contrast' | 'body' | 'change' | 'mix' | 'urge';
export interface RefineAsk { word: string; angle: RefineAngle; options?: string[] }

const ROTATION: RefineAngle[] = ['cause', 'contrast', 'body', 'change', 'mix', 'urge'];

/**
 * Which feeling to sharpen next, and how. The target is a named feeling from their latest message (a broad one first),
 * else the latest one they named. A broad word is first asked about in their own words ("what kind of sad?"), then with
 * two specific options from its family (straight away if they answered a "what kind" with another broad word);
 * specific words rotate through the angles, a different one from the last.
 */
export function chooseRefine(s: SessionRecord, latest: EmotionWord[]): RefineAsk | null {
  const hist = emotionHistory(s);
  const used = new Set([...hist.own, ...hist.adopted].map((w) => w.word));
  const named = latest.filter((w) => w.level !== 'vague');
  const target = named.find((w) => w.level === 'basic') ?? named.at(-1)
    ?? [...hist.own, ...hist.adopted].filter((w) => w.level !== 'vague').at(-1);
  if (!target) return null;
  const asked = agentTurns(s).flatMap((t) => (t.refine ? [t.refine] : []));
  const onWord = asked.filter((r) => r.word === target.word).map((r) => r.angle);
  const fam = familyOf(target.family);
  const lastAngle = asked.at(-1)?.angle;
  if (target.level === 'basic') {
    // Own words first; if they answered "what kind" with another broad word, they have tried: offer options now.
    if (!onWord.includes('kind') && lastAngle !== 'kind') return { word: target.word, angle: 'kind' };
    const options = (fam?.words ?? []).filter((w) => !BASIC.has(w) && !used.has(w)).slice(0, 2);
    if (!onWord.includes('options') && options.length === 2) return { word: target.word, angle: 'options', options };
  }
  const neighbour = (fam?.near ?? []).map((k) => familyOf(k)?.words.find((w) => !used.has(w))).find(Boolean);
  const fits = (a: RefineAngle) => a !== lastAngle && !onWord.includes(a) && (a !== 'contrast' || !!neighbour);
  const angle = ROTATION.find((a) => fits(a) && !asked.some((r) => r.angle === a)) ?? ROTATION.find(fits) ?? 'mix';
  return angle === 'contrast' ? { word: target.word, angle, options: [neighbour!] } : { word: target.word, angle };
}

/** The instruction for a REFINE reply (code picks the word and the angle; the scripted provider reads the first line). */
export function refineNote(r: RefineAsk): string {
  const w = `"${r.word}"`;
  const how: Record<RefineAngle, string> = {
    kind: `Ask what kind of ${w} it was for them, in their own words. Don't offer words yet.`,
    options: `Their word is still broad. Offer two more specific words that could fit, "${r.options?.[0]}" or "${r.options?.[1]}", plus "or something else?", as your question.`,
    cause: `Ask what exactly, at that point in the scene, set off the ${w}: a line, a look, an image, something about a character.`,
    contrast: `Help them tell it apart from a near feeling: ask whether it was closer to ${w} or to "${r.options?.[0]}", or something else.`,
    body: `Ask what the ${w} was like in their body while they watched.`,
    change: `Ask how the ${w} moved through the scene: whether it built, eased, or turned into something else.`,
    mix: `Ask whether anything else was mixed in with the ${w} at the same time.`,
    urge: `Ask what the ${w} made them want to do while they watched (look away, lean in, say something).`,
  };
  return `Feeling to sharpen: ${w} (angle: ${r.angle}). ${how[r.angle]}`;
}

/** What the guide is told about their feeling words before each reply (never to be listed back to them). */
export function emotionNote(s: SessionRecord, latestText: string): string {
  const { own, adopted } = emotionHistory(s);
  const fmt = (ws: EmotionWord[]) => ws.map((w) => `${w.word}${w.level === 'specific' ? '' : ` (${w.level})`}`).join(', ');
  const latest = emotionWordsIn(latestText);
  const mentioned = new Set([...own, ...adopted].map((w) => w.family).filter(Boolean));
  const nearby = [...new Set([...own, ...adopted].flatMap((w) => familyOf(w.family)?.near ?? []))].filter((k) => !mentioned.has(k));
  return [
    `Feeling words they have used so far, their own: ${fmt(own) || 'none yet'}.`,
    adopted.length ? `Taken up from your earlier replies (not their own words): ${fmt(adopted)}.` : '',
    latest.length ? `In their latest message: ${fmt(latest)}.` : 'Their latest message names no feeling.',
    nearby.length ? `Kinds of feeling near these that haven't come up (for your options only, never as a list): ${nearby.slice(0, 5).join(', ')}.` : '',
  ].filter(Boolean).join(' ');
}
