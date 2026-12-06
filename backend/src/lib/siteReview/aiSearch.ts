import type { AiRate, AiResponse, AiTrafficRow, AiVisibility, AiCompetitorReport } from '../../contract';
import * as AIM from '../aiSearch/metrics';
import { aiTraffic } from '../aiTraffic';
import { aiSourceLabel } from '../aiSources';
import { query } from '../db';
import { listGoals } from '../goals';
import { aiSearchOn } from '../installSettings';
import { listFindings } from '../siteReviews';
import { defang } from '../untrusted';
import { TRAFFIC_DAYS } from './traffic';

/**
 * AI search for the site review agent (category ai_visibility): what AI assistants answer to the project's questions
 * (when AI search is set up), what they cite, and the visits they send, as text for its tools. Answer texts, citation
 * titles and the classifier's quotes are written by AI providers, so they go between <ai_answers> tags, which the
 * system prompt marks as untrusted. The owner's own questions and competitor names are not.
 */

const DAY = 86_400_000;
const WINDOW_DAYS = 30;
const ANSWERS = 8, ANSWER_MAX = 1500, TOPICS = 30, QUESTIONS = 40, DOMAINS = 20;

export interface AiSearchDeps {
  answersOn: boolean; // AI search is set up for the project (and on for the install): the answer tools exist
  visibility: () => Promise<string>;
  answers: (q: { topic?: string; promptId?: string }) => Promise<string>;
  citations: () => Promise<string>;
  traffic: () => Promise<string>;
}

/** What the agent's first message says about AI search. */
export interface AiSearchBrief {
  brand: string | null; // null: AI search isn't set up, only AI traffic is available
  answers: number; // analysed answers in the window
  reported: Array<{ path: string; title: string; status: string }>; // AI search's own checks, open or dismissed
}

export const rateText = (r: AiRate) => (r.denominator ? `${r.numerator}/${r.denominator}${r.rate === null ? '' : ` (${Math.round(r.rate * 100)}%)`}` : 'no answers');
const pct = (v: number | null) => (v === null ? '–' : `${Math.round(v * 100)}%`);
const cut = (s: string, n: number) => (s.length > n ? `${defang(s.slice(0, n))}… (cut)` : defang(s));
const quote = (s: string) => `"${defang(s.replace(/\s+/g, ' ').trim())}"`;

export function visibilityText(v: AiVisibility, c: AiCompetitorReport): string {
  if (!v.responses) return `No analysed answers from ${v.from.slice(0, 10)} to ${v.to.slice(0, 10)}${v.failed ? ` (${v.failed} questions weren't answered)` : ''}: nothing to say about AI visibility yet.`;
  const names = new Map(c.entities.map((e) => [e.id, e.name]));
  const others = c.entities.filter((e) => !e.brand);
  const topicRivals = new Map(c.byTopic.map((t) => [t.topic ?? '', t.mentioned]));
  const rivalsIn = (topic: string | null) => {
    const m = topicRivals.get(topic ?? '');
    if (!m) return '';
    const list = Object.entries(m).filter(([id, r]) => id !== 'brand' && names.has(id) && r.numerator > 0).sort((a, b) => b[1].numerator - a[1].numerator);
    return list.length ? `; competitors mentioned: ${list.map(([id, r]) => `${names.get(id)} ${rateText(r)}`).join(', ')}` : '; no competitor mentioned';
  };
  const lines = [
    `AI search answers from ${v.from.slice(0, 10)} to ${v.to.slice(0, 10)}: ${v.responses} answered and analysed${v.failed ? `, ${v.failed} not answered` : ''}.`,
    `The brand: mentioned in ${rateText(v.mentioned)}, the site cited in the text in ${rateText(v.cited)}, a page of the site cited or consulted in ${rateText(v.sourced)}; average place in numbered lists ${v.rank.average ?? '–'} (over ${v.rank.n})${v.classified ? `; recommended in ${rateText(v.recommended)} of the classified answers` : ''}.`,
    others.length
      ? `Competitors:\n${others.map((e) => `- ${e.name}: mentioned in ${rateText(e.mentioned)}, cited in ${rateText(e.cited)}, share of voice ${pct(e.shareOfVoice)}, in ${e.mentionedWithoutBrand} answers without the brand`).join('\n')}`
      : 'No competitors are set up.',
    `By model:\n${v.byModel.map((m) => `- ${m.provider}/${m.model}: ${m.responses} answers, brand mentioned ${rateText(m.mentioned)}, cited ${rateText(m.cited)}`).join('\n')}`,
    `By topic (the brand's rates, then the competitors'):\n${v.byTopic.slice(0, TOPICS).map((t) => `- ${t.topic ?? '(no topic)'}: ${t.responses} answers; brand mentioned ${rateText(t.mentioned)}, cited ${rateText(t.cited)}${rivalsIn(t.topic)}`).join('\n')}`,
    `By question (question id: text):\n${v.byPrompt.slice(0, QUESTIONS).map((p) => `- ${p.promptId}: ${quote(p.prompt)}: ${p.responses} answers; brand mentioned ${rateText(p.mentioned)}, cited ${rateText(p.cited)}`).join('\n')}`,
    v.modelChanges.length ? `Model changes (a rate can move because the model did): ${v.modelChanges.map((m) => `${m.at.slice(0, 10)} ${m.provider}/${m.model} ${m.kind === 'version' ? `${m.from} → ${m.to}` : 'first asked'}`).join('; ')}` : '',
    v.issues.length
      ? `<ai_answers>\nPossible inaccuracies about the brand (a model's reading of answers against the brand's description, with quotes):\n${v.issues.slice(0, 10).map((i) => `- ${i.kind}: ${defang(i.claim)}${i.answerQuote ? `; the answer says ${quote(i.answerQuote)}` : ''}; the description says ${quote(i.sourceQuote)} (answer ${i.responseId})`).join('\n')}\n</ai_answers>`
      : '',
    `Limits of these numbers: ${v.limitations.join(' ')}`,
  ];
  return lines.filter(Boolean).join('\n\n');
}

export function answersText(list: AiResponse[]): string {
  if (!list.length) return 'No answers match.';
  const parts = list.map((a, i) => {
    const f = a.facts;
    const rivals = f?.competitors?.filter((c) => c.name && (c.mentioned || c.cited)).map((c) => `${c.name} (${[c.mentioned && 'mentioned', c.cited && 'cited', c.rank && `place ${c.rank}`].filter(Boolean).join(', ')})`);
    return [
      `Answer ${i + 1} (${a.id}): ${a.provider}/${a.model}, ${a.at.slice(0, 16).replace('T', ' ')}, to ${quote(a.prompt)}${a.topic ? ` [topic ${a.topic}]` : ''}`,
      f ? `Found: brand ${f.brandMentioned ? 'mentioned' : 'not mentioned'}, ${f.brandCited ? 'the site cited' : 'the site not cited'}${f.brandRank ? `, place ${f.brandRank}` : ''}; competitors: ${rivals?.length ? rivals.join(', ') : 'none'}` : 'Not analysed.',
      a.citations.length ? `Sources:\n${a.citations.slice(0, 12).map((c) => `  ${c.position}. ${defang(c.url)} (${c.own ? 'the site' : c.competitorId ? 'a competitor' : 'other'}, ${c.inline ? 'cited in the text' : 'consulted'})`).join('\n')}` : 'No sources.',
      `Text:\n${a.text ? cut(a.text, ANSWER_MAX) : `(none: ${a.status})`}`,
    ].join('\n');
  });
  return `<ai_answers>\n${parts.join('\n\n')}\n</ai_answers>`;
}

export function citationsText(r: Awaited<ReturnType<typeof AIM.citations>>): string {
  if (!r.responses) return 'No answers in the window.';
  return [
    `From ${r.from.slice(0, 10)} to ${r.to.slice(0, 10)}, ${r.citing} of ${r.responses} answers cited or consulted sources.`,
    `<ai_answers>\nMost cited sites:\n${r.domains.slice(0, DOMAINS).map((d) => `- ${defang(d.host)} (${d.own ? 'the site' : d.competitor ? `competitor ${d.competitor}` : 'other'}): ${d.responses} answers, cited in the text in ${d.inline}`).join('\n')}`,
    `The site's pages they cite:\n${r.ownPages.slice(0, DOMAINS).map((p) => `- ${defang(p.path)}${p.title ? ` ${quote(p.title)}` : ''}: ${p.responses} answers, in the text in ${p.inline}`).join('\n') || '(none)'}\n</ai_answers>`,
    r.competitors.length ? `Competitors' sites: ${r.competitors.map((c) => `${c.name} in ${c.responses} answers`).join(', ')}` : '',
  ].filter(Boolean).join('\n\n');
}

const trafficRow = (r: AiTrafficRow) =>
  `${r.label}: ${r.sessions} sessions, bounce rate ${pct(r.bounceRate)}${r.conversions === null ? '' : `, ${r.conversions} converted (${pct(r.conversionRate)})`}`;

export function trafficText(r: Awaited<ReturnType<typeof aiTraffic>>): string {
  return [
    `Visits from AI assistants, ${r.range.from.slice(0, 10)} to ${r.range.to.slice(0, 10)}${r.goal ? `, conversions to the goal "${r.goal.name}"` : ''}:`,
    r.sources.length ? r.sources.map((s) => `- ${trafficRow(s)}`).join('\n') : '- none',
    `Compared with: ${trafficRow(r.ai)}; ${trafficRow(r.organic)}; ${trafficRow(r.all)}.`,
    r.landingPages.length ? `Pages AI visitors land on:\n${r.landingPages.slice(0, 20).map((l) => `- ${l.path}: ${l.sessions} sessions (mostly ${aiSourceLabel(l.source)}), ${l.bounces} bounces${l.conversions === null ? '' : `, ${l.conversions} converted`}`).join('\n')}` : '',
    `Limits: ${r.limitations.join(' ')}`,
  ].filter(Boolean).join('\n');
}

/** The agent's AI search tools and brief for a review (category ai_visibility on). */
export async function aiSearchSide(pid: string, now = Date.now()): Promise<{ deps: AiSearchDeps; brief: AiSearchBrief }> {
  const w = { from: new Date(now - WINDOW_DAYS * DAY).toISOString(), to: new Date(now).toISOString() };
  const [[s], on, goals, reported] = await Promise.all([
    query<{ brand: string | null }>('SELECT brand FROM ai_search_settings WHERE project_id = $1', [pid]),
    aiSearchOn(),
    listGoals(pid),
    listFindings(pid, { status: 'open,dismissed', category: 'ai_visibility' }),
  ]);
  const answersOn = on && !!s?.brand;
  let vis: Promise<[AiVisibility, AiCompetitorReport]> | null = null;
  const visibility = () => (vis ??= Promise.all([AIM.visibility(pid, w, now), AIM.competitors(pid, w, now)]));
  const answers = answersOn ? (await visibility())[0].responses : 0;
  const goalId = goals.find((g) => g.filters.length)?.id;
  return {
    deps: {
      answersOn,
      visibility: async () => visibilityText(...(await visibility())),
      answers: async (q) => answersText(await AIM.responses(pid, { ...w, topic: q.topic, promptId: q.promptId, limit: String(ANSWERS) }, now)),
      citations: async () => citationsText(await AIM.citations(pid, w, now)),
      traffic: async () => trafficText(await aiTraffic(pid, { from: new Date(now - TRAFFIC_DAYS * DAY).toISOString(), to: w.to, goalId }, now)),
    },
    brief: {
      brand: answersOn ? s!.brand : null,
      answers,
      reported: reported.filter((f) => f.source === 'ai_search').map((f) => ({ path: f.path, title: f.title, status: f.status })),
    },
  };
}
