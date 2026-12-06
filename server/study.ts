/**
 * Field-study endpoints for the researcher view (mounted from server/api.ts).
 *
 *   GET  /api/study/overview?ds=<id>          → participants with their days, processing report and plan status
 *   GET  /api/study/plan?ds=<id>&pid=<id>     → the participant's session plan (null if none yet)
 *   POST /api/study/plan                      → { plan } : save it. A locked plan is only replaced by an unlock.
 *
 * Plans live in <data>/study/plans/<dataset>/<participant>.json; processing reports, written by
 * memory-palace/tools/build_study.py, in <data>/study/interim/<participant>/report.json. Both gitignored.
 */
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import type { StudyPlan } from '../src/core/studyPlan';
import { palaceConfig } from './palace';

const ID = /^[A-Za-z0-9_-]{1,64}$/;

const studyDir = () => path.join(palaceConfig().dataDir, 'study');
const planFile = (ds: string, pid: string) => path.join(studyDir(), 'plans', ds, `${pid}.json`);

function readJsonFile<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(body));
}

interface ManifestParticipant {
  id: string;
  has_physio?: boolean;
  days: Array<{ date: string; label?: string; episodes?: number; has_physio?: boolean }>;
}

function validPlan(p: unknown, ds: string): p is StudyPlan {
  const x = p as StudyPlan;
  return (
    !!x && x.version === 1 && x.dataset === ds && ID.test(x.participant ?? '') && (x.status === 'draft' || x.status === 'locked') &&
    Array.isArray(x.events) && x.events.length <= 20 &&
    x.events.every((e) => typeof e.episode_id === 'string' && (e.condition === 'system' || e.condition === 'control') && Number.isInteger(e.order)) &&
    Array.isArray(x.changes)
  );
}

export async function handleStudy(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  if (!url.pathname.startsWith('/api/study/')) return false;
  const ds = url.searchParams.get('ds') ?? 'study';
  if (!ID.test(ds)) return send(res, 400, { error: 'Bad dataset id' }), true;

  if (url.pathname === '/api/study/overview' && req.method === 'GET') {
    const m = readJsonFile<{ name?: string; participants?: ManifestParticipant[] }>(path.join(palaceConfig(ds).root, 'manifest.json'));
    if (!m) return send(res, 404, { error: `No dataset ${ds}` }), true;
    const participants = (m.participants ?? []).filter((p) => ID.test(p.id)).map((p) => {
      const plan = readJsonFile<StudyPlan>(planFile(ds, p.id));
      const report = readJsonFile<Record<string, unknown>>(path.join(studyDir(), 'interim', p.id, 'report.json'));
      return {
        id: p.id,
        has_physio: p.has_physio !== false,
        days: p.days,
        plan: plan ? { status: plan.status, events: plan.events.length, updated_at: plan.updated_at, warnings: plan.warnings } : null,
        report: report ? { steps: report.steps, bytes: report.bytes, models: report.models } : null,
      };
    });
    send(res, 200, { dataset: ds, name: m.name ?? ds, participants });
    return true;
  }

  if (url.pathname === '/api/study/plan' && req.method === 'GET') {
    const pid = url.searchParams.get('pid') ?? '';
    if (!ID.test(pid)) return send(res, 400, { error: 'Bad participant id' }), true;
    const plan = readJsonFile<StudyPlan>(planFile(ds, pid));
    send(res, 200, plan); // null when there is none yet
    return true;
  }

  if (url.pathname === '/api/study/plan' && req.method === 'POST') {
    const body = (await readBody(req)) as { plan?: unknown };
    const plan = body.plan;
    const target = (plan as StudyPlan | undefined)?.dataset ?? ds;
    if (!ID.test(target) || !validPlan(plan, target)) return send(res, 400, { error: 'Bad plan' }), true;
    const file = planFile(target, plan.participant);
    const old = readJsonFile<StudyPlan>(file);
    if (old?.status === 'locked' && plan.changes.at(-1)?.action !== 'unlock')
      return send(res, 409, { error: 'The saved plan is locked; unlock it first' }), true;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(plan, null, 2));
    send(res, 200, { ok: true });
    return true;
  }

  send(res, 404, { error: 'Not found' });
  return true;
}
