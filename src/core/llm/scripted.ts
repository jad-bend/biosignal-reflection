/**
 * Scripted (non-LLM) provider: build step 1 of the handoff, and the default
 * when no API key is configured. It speaks the same protocol as the real
 * model (tool_use → tool_result → text), so the orchestrator, tools, logging
 * and UI are exercised exactly as in a live session.
 */
import type { SignalsSummary } from '../signals';
import { lexicalFlags } from '../policy';
import type { ApiContentBlock, ApiMessage, LLMProvider, LLMRequest, LLMResponse } from './types';

type ToolUse = { name: string; input: Record<string, unknown> };
interface Facts {
  sessionId?: string;
  episodeId?: string;
  solo?: { note: string | null; where_they_differ_most: string | null; feeling_rating: number | null };
  checkin?: { available: boolean; label?: string; feeling?: number; energy?: number };
  signals?: SignalsSummary;
  divergence?: string;
}

const snippet = (t: string | undefined, n = 9) => {
  const words = (t ?? '').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  if (!words.length) return '';
  return words.slice(0, n).join(' ').replace(/[.,;:!?]+$/, '') + (words.length > n ? '…' : '');
};

function blocks(m: ApiMessage): Array<Record<string, unknown>> {
  return typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : (m.content as unknown as Array<Record<string, unknown>>);
}

function gatherFacts(messages: ApiMessage[]): Facts {
  const facts: Facts = {};
  const names = new Map<string, string>();
  for (const m of messages) {
    for (const b of blocks(m)) {
      if (b.type === 'text' && typeof b.text === 'string') {
        const sid = /Session id: (\S+?)\./.exec(b.text);
        const eid = /Episode id: (\S+?)\./.exec(b.text);
        if (sid) facts.sessionId = sid[1];
        if (eid) facts.episodeId = eid[1];
        const div = /Where the two differ most: (.+?) Asked which/.exec(b.text);
        if (div) facts.divergence = div[1];
      }
      if (b.type === 'tool_use') names.set(b.id as string, b.name as string);
      if (b.type === 'tool_result') {
        const name = names.get(b.tool_use_id as string);
        let out: Record<string, unknown> = {};
        try {
          out = JSON.parse(b.content as string);
        } catch {
          /* ignore */
        }
        if (name === 'get_solo_recall') facts.solo = out as Facts['solo'];
        if (name === 'get_checkin') facts.checkin = out as Facts['checkin'];
        if (name === 'get_signals_summary') facts.signals = out as unknown as SignalsSummary;
      }
    }
  }
  return facts;
}

/** Question lines per mode; each may ask for a card and needs some facts to be usable. */
type Line = { card?: string; needs?: (f: Facts) => boolean; text: (f: Facts) => string };

const EMOTION: Line[] = [
  { text: () => "Going back to the start of it, what's the first thing you remember noticing in your body?" },
  {
    card: 'heart_rate',
    needs: (f) => !!f.signals?.heart_rate,
    text: (f) => `Your heart went up to ${f.signals!.heart_rate!.peak} beats a minute here. Does that match how you remember it?`,
  },
  { text: () => 'What mattered most to you in that moment: what were you hoping for, or worried about?' },
  {
    card: 'checkin',
    needs: (f) => !!f.checkin?.available,
    text: (f) => `At the time you checked in as "${f.checkin!.label}". Was it closer to uneasy, rushed, or on edge, or something else?`,
  },
  { text: () => 'Where did you feel it most, and when did it start to ease?' },
  { text: () => 'Is there a word for it now that fits better than the one you started with?' },
];

const REASONING: Line[] = [
  { text: () => 'Can you walk me through what happened first, step by step?' },
  { text: () => 'At the point that felt worst, what exactly was said or done?' },
  {
    card: 'checkin',
    needs: (f) => !!f.checkin?.available,
    text: (f) => `At the time you checked in as "${f.checkin!.label}". How does that sit next to how you remember it now?`,
  },
  { text: () => 'What happened right after that?' },
  { text: () => 'If someone else who was there described it, what might they say happened?' },
  { text: () => 'What part of the memory feels most accurate to you now?' },
];

/**
 * Validation openers, one per reply number, each opening differently (v0.5:
 * not templated) and each recognised by the heuristic check.
 */
const VALIDATE: Array<(last: string) => string> = [
  () => 'It makes sense to look closely at this one.',
  (last) => `So it felt like "${snippet(last, 8)}".`,
  () => 'A lot of people feel exactly that in a moment like this.',
  () => 'The build-up before something like this can be the hardest part.',
  (last) => `It sounds like "${snippet(last, 6)}" stayed with you.`,
  () => 'Of course that stayed with you.',
];

const lastUserText = (messages: ApiMessage[]) => {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'user' && typeof m.content === 'string' && !/^(\[Session start\]|\[Correction\]|I'm ready)/.test(m.content)) return m.content;
  }
  return '';
};

export class ScriptedProvider implements LLMProvider {
  readonly kind = 'scripted' as const;
  private counter = 0;

  async complete(req: LLMRequest): Promise<LLMResponse> {
    if (req.purpose === 'classify') {
      const text = /<<<\n([\s\S]*)\n>>>/.exec(String(req.messages[0].content))?.[1] ?? '';
      const { source: _s, ...flags } = lexicalFlags(text);
      return this.reply([{ type: 'text', text: JSON.stringify(flags) }]);
    }
    if (req.purpose === 'tiebreak') {
      return this.reply([{ type: 'text', text: JSON.stringify({ route: 'emotion', justification: 'Scripted tie-break.' }) }]);
    }
    return this.agent(req.messages);
  }

  private reply(content: unknown[], stop: string = 'end_turn'): LLMResponse {
    return { content: content as ApiContentBlock[], stop_reason: stop, model: 'scripted', usage: { input_tokens: 0, output_tokens: 0 } };
  }

  private toolUse(calls: ToolUse[]): LLMResponse {
    return this.reply(
      calls.map((c) => ({ type: 'tool_use', id: `toolu_scripted_${++this.counter}`, name: c.name, input: c.input })),
      'tool_use',
    );
  }

  private agent(messages: ApiMessage[]): LLMResponse {
    const facts = gatherFacts(messages);
    // Current turn = everything after the last system (mode) message.
    let sysIdx = -1;
    for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === 'system') { sysIdx = i; break; }
    const modeText = sysIdx >= 0 ? String(messages[sysIdx].content) : '';
    const mode = /Current mode: REASONING/.test(modeText) ? 'reasoning' : 'emotion';
    const plan = /Reply type: (\w+)/.exec(modeText)?.[1] ?? 'OPEN';
    const turn = Number(/reply (\d+) of/.exec(modeText)?.[1] ?? '1');
    const inTurn = messages.slice(sysIdx + 1);
    const toolsDoneThisTurn = inTurn.some((m) => m.role === 'user');
    const prevUser = sysIdx > 0 ? messages[sysIdx - 1] : undefined;
    const correction = prevUser && typeof prevUser.content === 'string' && prevUser.content.startsWith('[Correction]');
    // Cards shown in earlier turns (this turn's own card must not change which line is used).
    const cardsShown = messages.slice(0, sysIdx + 1).flatMap(blocks).filter((b) => b.type === 'tool_result' && String(b.content).includes('"shown":true')).length;

    const last = lastUserText(messages) || facts.solo?.note || '';
    const bank = mode === 'emotion' ? EMOTION : REASONING;
    let line: Line | undefined;
    for (let i = (turn - 1) % bank.length, n = 0; n < bank.length; i = (i + 1) % bank.length, n++) {
      const l = bank[i];
      if (l.needs && !l.needs(facts)) continue;
      if (l.card && cardsShown >= 2) continue;
      line = l;
      break;
    }

    if (!toolsDoneThisTurn) {
      const calls: ToolUse[] = [];
      if (!facts.solo) calls.push({ name: 'get_solo_recall', input: { session_id: facts.sessionId } });
      if (!facts.checkin) calls.push({ name: 'get_checkin', input: { episode_id: facts.episodeId } });
      if (!facts.signals) calls.push({ name: 'get_signals_summary', input: { episode_id: facts.episodeId } });
      if (plan === 'OPEN' && line?.card) calls.push({ name: 'show_evidence_card', input: { type: line.card, episode_id: facts.episodeId } });
      if (calls.length) return this.toolUse(calls);
    }

    if (plan === 'CLOSING') {
      const now = snippet(last, 10);
      const text = mode === 'emotion'
        ? `So: talking it through, "${now}". Your first line left some of that out; it was a bigger part of this moment than you drew.`
        : `So: what happened, in your words, is "${now}". Your first line had it more intense than you describe it now.`;
      return this.reply([{ type: 'text', text }]);
    }
    if (plan === 'FIRST') {
      const where = facts.divergence ?? facts.solo?.where_they_differ_most ?? 'Your line and your body\'s record differ in places.';
      return this.reply([{ type: 'text', text: `${VALIDATE[0]('')} ${where} What was going on for you then?` }]);
    }
    const validate = correction ? "Of course, let's set that aside." : VALIDATE[(turn - 1) % VALIDATE.length](last);
    if (plan === 'REFLECT_ONLY') return this.reply([{ type: 'text', text: `${validate} That's worth staying with for a moment.` }]);
    return this.reply([{ type: 'text', text: `${validate} ${line ? line.text(facts) : ''}`.trim() }]);
  }
}
