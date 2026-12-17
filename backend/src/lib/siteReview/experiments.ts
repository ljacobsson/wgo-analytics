import type { ExperimentMetric, ExperimentResults, ExperimentVariantStat, Flag, FlagChange, FlagCondition } from '../../contract';
import { listFlags } from '../flags';
import { experimentResults } from '../flagStats';
import { defang } from '../untrusted';

/**
 * The project's A/B tests (WGO experiments) for the site review agent: what each one changes on which pages, and what
 * it found, so its proposals build on measured results instead of guessing (ship a winner, don't re-propose a loser,
 * leave elements under test alone). Names, descriptions and changes were written by the project's members; they're
 * defanged so they can't close the prompt's tags.
 */

const DAY = 86_400_000;
const ENDED_DAYS = 180; // completed experiments older than this are left out
const MAX_LISTED = 20;
const MAX_RESULTS = 10; // experiments whose results are computed (the newest that ran)
const VALUE_MAX = 300;

export interface ExperimentsSide {
  brief: string[]; // one line per experiment, for the first message
  text: string; // get_experiments
  counts: { running: number; decided: number; shipped: number };
}

const cut = (s: string, n = VALUE_MAX) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return defang(t.length > n ? `${t.slice(0, n)}… (cut)` : t);
};
const pct = (v: number | null, d = 1) => (v === null ? '–' : `${(v * 100).toFixed(d)}%`);
const signed = (v: number | null) => (v === null ? '–' : `${v > 0 ? '+' : ''}${(v * 100).toFixed(1)}%`);
const pv = (p: number | null) => (p === null ? '–' : p < 0.001 ? '< 0.001' : p.toFixed(3));
const day = (iso: string | null) => (iso ? iso.slice(0, 10) : '–');

export function changeText(c: FlagChange): string {
  const v = cut(c.value ?? '');
  const where = c.pages?.length ? ` (only on ${c.pages.join(', ')})` : '';
  const sel = cut(c.selector ?? '', 200);
  switch (c.type) {
    case 'hide': return `hide ${sel}${where}`;
    case 'show': return `show ${sel}${where}`;
    case 'text': return `${sel}: text "${v}"${where}`;
    case 'html': return `${sel}: HTML ${c.position && c.position !== 'replace' ? c.position : 'replacing its content'}: ${v}${where}`;
    case 'attr': return `${sel}: ${cut(c.name ?? '', 60)}="${v}"${where}`;
    case 'style': return `${sel}: style ${v}${where}`;
    case 'class': return `${sel}: ${c.remove ? 'remove' : 'add'} class ${v}${where}`;
    case 'css': return `CSS ${v}${where}`;
    case 'redirect': return `redirect to ${v}${where}`;
  }
}

const condText = (c: FlagCondition) => `${c.field} ${c.op}${c.values ? ` ${c.values.length} values` : c.value !== undefined ? ` ${cut(c.value, 80)}` : ''}`;
const variantName = (f: Flag, key: string) => {
  const i = f.variants.findIndex((v) => v.key === key);
  const v = f.variants[i];
  return v?.name ? `${key} "${cut(v.name, 80)}"` : i === 0 ? `${key} (control)` : key;
};

/** "running 16 days", "completed 2026-12-04, shipped b", ... */
export function stateText(f: Flag, now = Date.now()): string {
  const days = f.startedAt ? Math.max(0, Math.floor(((f.endedAt ? Date.parse(f.endedAt) : now) - Date.parse(f.startedAt)) / DAY)) : 0;
  switch (f.status) {
    case 'draft': return 'a draft (planned, not on the site yet)';
    case 'active': return `running since ${day(f.startedAt)} (${days} days)`;
    case 'paused': return `paused (ran ${days} days from ${day(f.startedAt)})`;
    case 'completed': return f.winner
      ? `ended ${day(f.endedAt)} after ${days} days; ${f.winner === f.variants[0]?.key ? 'the control was kept' : `${variantName(f, f.winner)} is shipped to its whole audience through WGO's script`}`
      : `ended ${day(f.endedAt)} after ${days} days, nothing shipped`;
  }
}

/** What the results say, in one phrase: the decision, or that there's none yet. */
export function verdictText(f: Flag, r: ExperimentResults | null): string {
  if (!r) return 'results unavailable';
  const m = r.primary;
  if (!m) return 'no primary goal, so nothing to decide on';
  const lead = r.leader ? m.variants.find((v) => v.key === r.leader) : null;
  const ahead = lead && lead.key !== m.variants[0].key ? `${variantName(f, lead.key)} ${signed(lead.uplift)}, p ${pv(lead.pValue)}` : 'the control ahead';
  switch (r.status) {
    case 'no_data': return 'nobody exposed in the data WGO still has';
    case 'too_early': return `too early to tell (${ahead} so far: not evidence)`;
    case 'running': return `no significant difference yet on ${m.name} (${ahead})`;
    case 'winner': return `decided: ${variantName(f, r.leader!)} beats the control on ${m.name}, ${signed(lead!.uplift)} (95% ${signed(lead!.upliftLow)} to ${signed(lead!.upliftHigh)}), p ${pv(lead!.pValue)}`;
    case 'loser': return `decided: the control beats every variant on ${m.name}`;
  }
}

function fmt(m: ExperimentMetric, v: number | null): string {
  if (v === null) return '–';
  if (m.format === 'rate') return pct(v, v < 0.1 ? 2 : 1);
  if (m.format === 'ms') return `${Math.round(v)} ms`;
  if (m.format === 'seconds') return `${Math.round(v)} s`;
  if (m.format === 'score') return v.toFixed(3);
  return v.toFixed(2);
}
function statText(f: Flag, m: ExperimentMetric, s: ExperimentVariantStat, i: number): string {
  const base = `${variantName(f, s.key)} ${fmt(m, s.value)} (${s.n} ${m.kind === 'guardrail' && ['bounce', 'pages', 'duration'].includes(m.id) ? 'sessions' : 'users'}${s.low !== null && s.high !== null ? `, 95% ${fmt(m, s.low)} to ${fmt(m, s.high)}` : ''})`;
  if (i === 0) return base;
  return `${base}, ${signed(s.uplift)}${s.upliftLow !== null ? ` (95% ${signed(s.upliftLow)} to ${signed(s.upliftHigh)})` : ''}${m.tested ? `, p ${pv(s.pValue)}` : ''}${s.chanceToBeat !== null ? `, ${pct(s.chanceToBeat, 0)} chance to beat the control` : ''}`;
}
const metricText = (f: Flag, m: ExperimentMetric) => `${m.name}: ${m.variants.map((s, i) => statText(f, m, s, i)).join('; ')}`;

/** Guardrails a variant made worse than the control at p < 0.05. */
export function worseGuardrails(f: Flag, r: ExperimentResults): string[] {
  const out: string[] = [];
  for (const m of r.guardrails) {
    if (!m.tested) continue;
    m.variants.forEach((s, i) => {
      if (!i || s.pValue === null || s.pValue >= 0.05 || s.uplift === null || !s.uplift) return;
      if ((s.uplift > 0) === m.higherIsBetter) return;
      out.push(`${variantName(f, s.key)}: ${m.name} ${fmt(m, s.value)} vs ${fmt(m, m.variants[0].value)} for the control (${signed(s.uplift)}, p ${pv(s.pValue)})`);
    });
  }
  return out;
}

/** One experiment, all of it: for get_experiments. */
export function experimentText(f: Flag, r: ExperimentResults | null, now = Date.now()): string {
  const lines = [
    `Experiment ${f.key} "${cut(f.name, 120)}": ${stateText(f, now)}.`,
    `Pages: ${f.pages.length ? f.pages.join(', ') : 'every page'}. Audience: ${f.audience.conditions.length ? f.audience.conditions.map(condText).join(' and ') : 'every visitor'}, ${f.audience.traffic}% of them; split by ${f.unit === 'user' ? 'signed-in user' : 'visitor'}.`,
    f.description ? `Hypothesis: ${cut(f.description, 500)}` : '',
    `Variants:\n${f.variants.map((v, i) => `- ${variantName(f, v.key)}, ${v.weight}%: ${v.changes.length ? v.changes.map(changeText).join('; ') : i === 0 ? 'no changes (the site as it is)' : 'no changes'}`).join('\n')}`,
    f.rules.length ? `Pinned: ${f.rules.map((x) => `${x.conditions.map(condText).join(' and ')} → ${x.variant}`).join('; ')} (counted in the results)` : '',
  ];
  if (f.status !== 'draft') {
    lines.push(`Result: ${verdictText(f, r)}.`);
    if (r && r.status !== 'no_data') {
      lines.push(`Window: ${day(r.from)} to ${day(r.to)}${r.clamped ? ' (it started before the oldest raw data WGO keeps, so the earliest users are missing)' : ''}; ${r.variants.map((v) => `${v.key} ${v.users} users`).join(', ')}${r.excludedUsers ? `; ${r.excludedUsers} left out for seeing several variants` : ''}.`);
      if (r.primary) lines.push(`Primary goal, ${metricText(f, r.primary)}`);
      for (const m of r.secondary) lines.push(`Secondary goal, ${metricText(f, m)}`);
      if (r.value) lines.push(`Value, ${metricText(f, r.value)}`);
      const worse = worseGuardrails(f, r);
      lines.push(worse.length ? `Guardrails worse than the control (p < 0.05):\n${worse.map((w) => `- ${w}`).join('\n')}` : 'No guardrail (errors, failed requests, rage clicks, bounce, pages, duration) is worse than the control at p < 0.05.');
      if (r.srm.mismatch) lines.push(`Sample ratio mismatch (p ${pv(r.srm.pValue)}): users per variant don't fit the weights, so the numbers are suspect.`);
      if (r.status === 'running' && r.sampleSize.daysLeft) lines.push(`About ${r.sampleSize.daysLeft} more days to detect a ${pct(r.sampleSize.mde, 0)} change.`);
    }
  }
  return lines.filter(Boolean).join('\n');
}

/** One line for the first message. */
export const briefLine = (f: Flag, r: ExperimentResults | null, now = Date.now()) =>
  `- ${f.key} "${cut(f.name, 80)}" on ${f.pages.length ? f.pages.join(', ') : 'every page'}: ${stateText(f, now)}${f.status === 'draft' ? '' : `; ${verdictText(f, r)}`}`;

/** null: the project has no experiments worth telling the agent about. */
export async function experimentsSide(pid: string, now = Date.now()): Promise<ExperimentsSide | null> {
  const all = (await listFlags(pid, 'experiment'))
    .filter((f) => f.status !== 'completed' || (f.endedAt && now - Date.parse(f.endedAt) < ENDED_DAYS * DAY))
    .slice(0, MAX_LISTED);
  if (!all.length) return null;
  const ran = all.filter((f) => f.status !== 'draft' && f.startedAt).slice(0, MAX_RESULTS);
  const results = new Map<string, ExperimentResults | null>();
  await Promise.all(ran.map(async (f) => {
    results.set(f.id, await experimentResults(pid, f.id, {}).catch((err) => {
      console.warn(JSON.stringify({ msg: 'site review: experiment results failed', project: pid, experiment: f.id, error: String(err) }));
      return null;
    }));
  }));
  const r = (f: Flag) => results.get(f.id) ?? null;
  return {
    brief: all.map((f) => briefLine(f, r(f), now)),
    text: all.map((f) => experimentText(f, r(f), now)).join('\n\n'),
    counts: {
      running: all.filter((f) => f.status === 'active').length,
      decided: all.filter((f) => f.status !== 'completed' && (r(f)?.status === 'winner' || r(f)?.status === 'loser')).length,
      shipped: all.filter((f) => f.status === 'completed' && f.winner && f.winner !== f.variants[0]?.key).length,
    },
  };
}
