import type { AiOutcomeNotice, AnalyticsEvent, ExecutiveSummaryNotice, LlmCall, CompetitorReportNotice, SummaryKpi, FilterScope, LogRecord, SiteReviewNotice, SlackTemplate, Span, TriggerKind, TriggerMetric, TriggerWebhookPayload } from '../api/contract';

/**
 * Slack messages of triggers: the default one, and a trigger's own design (SlackTemplate: Block Kit blocks with
 * {{variables}}). Pure code, copied verbatim to dashboard/src/lib/slackTemplate.ts so the message designer previews
 * exactly what is sent (test/slackTemplate.test.ts checks the copies match).
 */

export const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// ---------------------------------------------------------------- describing rows and numbers

export function describe(e: AnalyticsEvent): string {
  const where = [e.path, e.city && e.country ? `${e.city}, ${e.country}` : e.country].filter(Boolean).join(' · ');
  const what =
    e.type === 'click' ? `click “${e.trackName || e.elementText || e.selector || '?'}”`
    : e.type === 'error' ? `error: ${e.errorMessage ?? ''}`
    : e.type === 'http_error' ? `${e.httpMethod} ${e.httpRoute ?? e.httpUrl} → ${e.httpStatus}`
    : e.type === 'custom' ? `${e.name}`
    : e.type === 'pageview' ? `pageview ${e.path ?? ''}`
    : e.type;
  return where ? `${what}  (${where})` : what;
}

const SEVERITY: Array<[number, string]> = [[21, 'FATAL'], [17, 'ERROR'], [13, 'WARN'], [9, 'INFO'], [5, 'DEBUG'], [0, 'TRACE']];
const severityName = (n: number) => SEVERITY.find(([min]) => n >= min)![1];

export function describeLog(l: LogRecord): string {
  return `[${l.severityText || severityName(l.severityNumber)}] ${l.service}: ${l.body.replace(/\s+/g, ' ')}`;
}

export function describeSpan(s: Span): string {
  const ms = s.durationMs >= 1000 ? `${(s.durationMs / 1000).toFixed(2)} s` : `${Math.round(s.durationMs)} ms`;
  return `${s.service}: ${s.name} · ${ms}${s.statusCode === 2 ? ` · error${s.statusMessage ? `: ${s.statusMessage}` : ''}` : ''}`;
}

/** "chat gpt-4o-mini · weather-chat · 1,234 tokens · $0.0123 · 1.24 s · error: …" */
export function describeLlmCall(c: LlmCall): string {
  const ms = c.durationMs >= 1000 ? `${(c.durationMs / 1000).toFixed(2)} s` : `${Math.round(c.durationMs)} ms`;
  const tokens = (c.inputTokens ?? 0) + (c.outputTokens ?? 0);
  return [
    c.kind === 'tool' ? `tool ${c.toolName ?? ''}`.trim() : `${c.operation} ${c.model ?? ''}`.trim(),
    c.function, c.userId ? `user ${c.userId}` : null, tokens ? `${tokens.toLocaleString('en-US')} tokens` : null,
    c.costUsd != null ? `$${c.costUsd.toFixed(4)}` : null, ms, c.status === 'error' ? `error${c.error ? `: ${c.error}` : ''}` : null,
  ].filter(Boolean).join(' · ');
}

const NOUN: Record<FilterScope, string> = { events: 'event', logs: 'log record', spans: 'span', llm: 'LLM call' };

const AGG_LABEL: Record<TriggerMetric['agg'], string> = {
  count: 'Count', sessions: 'Sessions', session_rate: 'Share of sessions', sum: 'Sum', avg: 'Average', p75: 'p75', p95: 'p95',
};
export const fmtValue = (v: number | null | undefined, m?: TriggerMetric) => {
  if (v == null) return 'no data';
  if (m?.agg === 'session_rate') return `${(v * 100).toFixed(1)}%`;
  if (m?.field && /cost|usd/i.test(m.field)) return `$${v >= 100 ? v.toFixed(0) : v >= 1 ? v.toFixed(2) : v.toFixed(4)}`;
  if (m?.field && /duration|ms$|lcp|inp|fcp|ttfb/i.test(m.field)) return v >= 1000 ? `${(v / 1000).toFixed(2)} s` : `${Math.round(v)} ms`;
  return Number.isInteger(v) ? v.toLocaleString('en-US') : v.toFixed(2);
};
const windowText = (min?: number) => (!min ? '' : min < 60 ? `${min} minutes` : min === 60 ? 'hour' : min < 1440 ? `${min / 60} hours` : '24 hours');

/** "Count in the last 15 minutes is 34, above 20" / "… is 3, unusually low (usually 9–15)" / "… is back to normal: 12". */
export function describeAggregate(p: Pick<TriggerWebhookPayload, 'kind' | 'state' | 'value' | 'metric' | 'condition' | 'windowMinutes' | 'baseline'>): string {
  const m = p.metric;
  const what = `${m ? AGG_LABEL[m.agg] : 'Value'}${m?.field ? ` of ${m.field}` : ''} in the last ${windowText(p.windowMinutes)}`;
  const v = fmtValue(p.value, m);
  if (p.state === 'resolved') return `${what} is back to normal: ${v}.`;
  const c = p.condition;
  if (c && 'op' in c) return `${what} is ${v}, ${c.op} ${fmtValue(c.value, m)}.`;
  const b = p.baseline;
  const usual = b ? ` (usually ${fmtValue(b.low, m)} to ${fmtValue(b.high, m)})` : '';
  const dir = b && p.value != null && p.value < b.median ? 'low' : 'high';
  return `${what} is ${v}, unusually ${dir}${usual}.`;
}

// ---------------------------------------------------------------- variables

/** A variable's text as plain text, and (when it carries formatting) as Slack mrkdwn. */
interface Value { plain: string; mrkdwn?: string }
type Vars = Record<string, Value>;

const isAggregate = (p: Pick<TriggerWebhookPayload, 'kind'>) => p.kind === 'threshold' || p.kind === 'anomaly';

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
const SEVERITY_DOT: Record<SiteReviewNotice['findings'][number]['severity'], string> = { high: '🔴', medium: '🟠', low: '⚪' };

/** "Site review of https://example.com: 6 new findings, 7 still open, 1 resolved (24 pages)." / "… failed: why". */
export function describeReview(r: SiteReviewNotice): string {
  if (r.status === 'failed') return `The site review of ${r.origin} failed${r.error ? `: ${r.error.replace(/[.\s]+$/, '')}` : ''}.`;
  return `Site review of ${r.origin}: ${plural(r.found, 'new finding')}, ${r.stillOpen.toLocaleString('en-US')} still open, ${r.resolved.toLocaleString('en-US')} resolved (${plural(r.pages, 'page')} reviewed).`;
}

const CHANGE_VERB: Record<CompetitorReportNotice['top'][number]['type'], string> = { added: 'added', changed: 'changed', removed: 'removed' };

/** "Competitor report: 3 changes among 5 competitors." / "… failed: why". */
export function describeCompetitorReport(r: CompetitorReportNotice): string {
  if (r.status === 'failed') return `The competitor report failed${r.error ? `: ${r.error.replace(/[.\s]+$/, '')}` : ''}.`;
  if (r.baseline) return `Competitor watch took its first look at ${plural(r.competitors, 'competitor')}; changes are reported from the next check.`;
  return `Competitor report: ${r.headline ? r.headline.replace(/[.\s]+$/, '') : plural(r.changes, 'change')} (${plural(r.competitors, 'competitor')} checked).`;
}

/** "Visitors 4,210 ▲ +12%", "Bounce rate 41% ▼ −2.1 pts": a summary KPI with its change. */
export function describeKpi(k: SummaryKpi): string {
  const n = (v: number, d = 1) => v.toLocaleString('en-US', { maximumFractionDigits: d });
  const v = k.value;
  let value = '–';
  if (v != null) {
    if (k.unit === 'percent') value = `${n(v * 100, Math.abs(v) < 0.1 ? 2 : 1)}%`;
    else if (k.unit === 'ms') value = Math.abs(v) >= 1000 ? `${n(v / 1000, 2)} s` : `${n(v, 0)} ms`;
    else if (k.unit === 'money') value = `${n(v, Math.abs(v) >= 100 ? 0 : 2)}${k.currency ? ` ${k.currency}` : ''}`;
    else if (k.unit === 'count' || k.unit === 'score') value = n(v, 0);
    else value = n(v, 2);
  }
  let change = '';
  if (k.trend && k.delta != null) {
    const arrow = k.trend === 'up' ? '▲' : k.trend === 'down' ? '▼' : '–';
    if (k.unit === 'percent') change = ` ${arrow} ${k.delta >= 0 ? '+' : '−'}${n(Math.abs(k.delta * 100))} pts`;
    else if (k.unit === 'position') change = ` ${arrow} ${k.delta >= 0 ? '+' : '−'}${n(Math.abs(k.delta))}`;
    else if (k.change != null) change = ` ${arrow} ${k.change >= 0 ? '+' : '−'}${n(Math.abs(k.change * 100), Math.abs(k.change) >= 0.1 ? 0 : 1)}%`;
  }
  return `${k.label} ${value}${change}`;
}

/** "Executive summary “Weekly”: 8–14 Dec 2026 is ready." / "… failed: why". */
export function describeExecutiveSummary(n: ExecutiveSummaryNotice): string {
  if (n.status === 'failed') return `The executive summary “${n.name}” for ${n.periodLabel} failed${n.error ? `: ${n.error.replace(/[.\s]+$/, '')}` : ''}.`;
  return `The executive summary “${n.name}” for ${n.periodLabel} is ready.`;
}

const VERDICT_ICON: Record<AiOutcomeNotice['verdict'], string> = { improved: '📈', regressed: '📉', no_clear_change: '➖', too_few_answers: '❔', too_early: '⏳' };
const VERDICT_LINE: Record<AiOutcomeNotice['verdict'], string> = {
  improved: 'improved after the deployment', regressed: 'worse after the deployment', no_clear_change: 'no clear change after the deployment',
  too_few_answers: 'too few answers to say', too_early: 'too early to say',
};

/** "AI answers for “title” (/path): improved after the deployment of pull request #57." */
export function describeAiOutcome(o: AiOutcomeNotice): string {
  return `AI answers for “${o.title}” (${o.path}): ${VERDICT_LINE[o.verdict]} of pull request #${o.prNumber}${o.release ? ` (release ${o.release})` : ''}.`;
}

/** When it fired: in mrkdwn a Slack date, shown in each reader's own time zone ("Today 14:05"); elsewhere UTC. */
function firedTime(iso: string): Value {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return { plain: iso };
  const utc = `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  return { plain: utc, mrkdwn: `<!date^${Math.floor(ms / 1000)}^{date_short_pretty} {time}|${utc}>` };
}

/** The variables of a notification (see SLACK_TEMPLATE_VARIABLES), except row fields (resolved on demand). */
export function templateVars(p: TriggerWebhookPayload): Vars {
  const test = p.test ? '[test] ' : '';
  const common: Vars = {
    'trigger.name': { plain: p.trigger.name },
    'project.name': { plain: p.project.name },
    url: { plain: p.url },
    firedAt: { plain: p.firedAt },
    time: firedTime(p.firedAt),
    scope: { plain: p.scope ?? 'events' },
  };
  const r = p.siteReview;
  if (p.kind === 'site_review' && r) {
    const line = describeReview(r);
    const list = r.findings.map((f) => ({ plain: `${SEVERITY_DOT[f.severity]} ${f.title} (${f.path})`, md: `${SEVERITY_DOT[f.severity]} ${esc(f.title)} (\`${esc(f.path)}\`)` }));
    const more = r.found > r.findings.length ? `…and ${r.found - r.findings.length} more` : '';
    const overview = r.overview ?? '';
    return {
      ...common,
      headline: { plain: `${test}${r.status === 'failed' ? '⚠️' : '🔎'} ${p.trigger.name}` },
      summary: { plain: `${line} Project ${p.project.name}.`, mrkdwn: `${esc(line)} Project *${esc(p.project.name)}*.` },
      findings_list: {
        plain: [...list.map((l) => `• ${l.plain.slice(0, 180)}`), more].filter(Boolean).join('\n'),
        mrkdwn: [...list.map((l) => `• ${l.md.slice(0, 200)}`), more].filter(Boolean).join('\n').slice(0, 2900),
      },
      'review.status': { plain: r.status },
      'review.origin': { plain: r.origin },
      'review.pages': { plain: String(r.pages) },
      'review.found': { plain: String(r.found) },
      'review.stillOpen': { plain: String(r.stillOpen) },
      'review.resolved': { plain: String(r.resolved) },
      'review.overview': { plain: overview, mrkdwn: esc(overview).slice(0, 2900) },
      'review.error': { plain: r.error ?? '' },
      matches_list: { plain: '' },
      matches: { plain: '' },
      state: { plain: '' },
      value: { plain: '' },
      explanation: { plain: '' },
    };
  }
  const cr = p.competitorReport;
  if (p.kind === 'competitor_watch' && cr) {
    const line = describeCompetitorReport(cr);
    const list = cr.top.map((c) => ({ plain: `${c.competitor} ${CHANGE_VERB[c.type]}: ${c.text}`, md: `*${esc(c.competitor)}* ${CHANGE_VERB[c.type]}: ${esc(c.text)}` }));
    const more = cr.changes > cr.top.length ? `…and ${cr.changes - cr.top.length} more` : '';
    const digest = cr.summary ?? '';
    return {
      ...common,
      headline: { plain: `${test}${cr.status === 'failed' ? '⚠️' : '🕵️'} ${p.trigger.name}` },
      summary: { plain: `${line} Project ${p.project.name}.`, mrkdwn: `${esc(line)} Project *${esc(p.project.name)}*.` },
      changes_list: {
        plain: [...list.map((l) => `• ${l.plain.slice(0, 180)}`), more].filter(Boolean).join('\n'),
        mrkdwn: [...list.map((l) => `• ${l.md.slice(0, 200)}`), more].filter(Boolean).join('\n').slice(0, 2900),
      },
      'report.status': { plain: cr.status },
      'report.headline': { plain: cr.headline ?? '' },
      'report.summary': { plain: digest, mrkdwn: esc(digest).slice(0, 2900) },
      'report.changes': { plain: String(cr.changes) },
      'report.competitors': { plain: String(cr.competitors) },
      'report.error': { plain: cr.error ?? '' },
      matches_list: { plain: '' },
      matches: { plain: '' },
      state: { plain: '' },
      value: { plain: '' },
      explanation: { plain: '' },
    };
  }
  const es = p.executiveSummary;
  if (p.kind === 'executive_summary' && es) {
    const line = describeExecutiveSummary(es);
    const kpis = es.kpis.map(describeKpi);
    return {
      ...common,
      headline: { plain: `${test}${es.status === 'failed' ? '⚠️' : '📊'} ${p.trigger.name}` },
      summary: { plain: `${line} Project ${p.project.name}.`, mrkdwn: `${esc(line)} Project *${esc(p.project.name)}*.` },
      kpis_list: { plain: kpis.map((k) => `• ${k}`).join('\n'), mrkdwn: kpis.map((k) => `• ${esc(k)}`).join('\n').slice(0, 2900) },
      highlights_list: { plain: es.highlights.map((h) => `• ${h}`).join('\n'), mrkdwn: es.highlights.map((h) => `• ${esc(h)}`).join('\n').slice(0, 2900) },
      'summary.name': { plain: es.name },
      'summary.status': { plain: es.status },
      'summary.period': { plain: es.periodLabel },
      'summary.error': { plain: es.error ?? '' },
      matches_list: { plain: '' },
      matches: { plain: '' },
      state: { plain: '' },
      value: { plain: '' },
      explanation: { plain: '' },
    };
  }
  const o = p.aiOutcome;
  if (p.kind === 'ai_visibility' && o) {
    const line = describeAiOutcome(o);
    return {
      ...common,
      headline: { plain: `${test}${VERDICT_ICON[o.verdict]} ${p.trigger.name}` },
      summary: { plain: `${line} Project ${p.project.name}.`, mrkdwn: `${esc(line)} Project *${esc(p.project.name)}*.` },
      'outcome.verdict': { plain: o.verdict },
      'outcome.summary': { plain: o.summary, mrkdwn: esc(o.summary).slice(0, 2900) },
      'finding.title': { plain: o.title },
      'finding.path': { plain: o.path },
      'pr.number': { plain: String(o.prNumber) },
      'pr.url': { plain: o.prUrl },
      release: { plain: o.release ?? '' },
      matches_list: { plain: '' },
      matches: { plain: '' },
      state: { plain: '' },
      value: { plain: '' },
      explanation: { plain: '' },
    };
  }
  if (isAggregate(p)) {
    const line = describeAggregate(p);
    const explanation = p.explanation && p.state !== 'resolved' ? p.explanation : '';
    return {
      ...common,
      headline: { plain: `${test}${p.state === 'resolved' ? '✅ Resolved' : '🔔'} ${p.trigger.name}` },
      summary: { plain: `${line} Project ${p.project.name}.`, mrkdwn: `${esc(line)} Project *${esc(p.project.name)}*.` },
      state: { plain: p.state ?? '' },
      value: { plain: fmtValue(p.value, p.metric) },
      explanation: { plain: explanation, mrkdwn: esc(explanation).slice(0, 2900) },
      matches_list: { plain: '' },
      matches: { plain: '' },
    };
  }
  const what = `${p.matches} matching ${NOUN[p.scope ?? 'events']}${p.matches === 1 ? '' : 's'}`;
  const described = p.logs ? p.logs.map(describeLog) : p.spans ? p.spans.map(describeSpan) : p.llmCalls ? p.llmCalls.map(describeLlmCall) : p.events.map(describe);
  const recent = described.slice(-5).reverse();
  return {
    ...common,
    headline: { plain: `🔔 ${test}${p.trigger.name}` },
    summary: { plain: `${what} in ${p.project.name}`, mrkdwn: `${what} in *${esc(p.project.name)}*` },
    matches_list: { plain: recent.map((d) => `• ${d.slice(0, 180)}`).join('\n'), mrkdwn: recent.map((d) => `• ${esc(d).slice(0, 180)}`).join('\n').slice(0, 2900) },
    matches: { plain: String(p.matches) },
    state: { plain: '' },
    value: { plain: '' },
    explanation: { plain: '' },
  };
}

/** `obj` at a dotted path; keys may contain dots themselves (attributes["http.route"]), longest key first. */
function at(obj: unknown, segs: string[]): unknown {
  if (!segs.length) return obj;
  if (obj === null || typeof obj !== 'object') return undefined;
  for (let i = segs.length; i > 0; i--) {
    const key = segs.slice(0, i).join('.');
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      const v = at((obj as Record<string, unknown>)[key], segs.slice(i));
      if (v !== undefined) return v;
    }
  }
  return undefined;
}

const ROWS = { event: 'events', log: 'logs', span: 'spans', llm: 'llmCalls' } as const;

/** A variable's value: a named one, or a field of the most recent matching row ("event.path", "span.attributes.http.route", "llm.model"). */
function lookup(name: string, vars: Vars, p: TriggerWebhookPayload): Value {
  if (vars[name]) return vars[name];
  const [head, ...rest] = name.split('.');
  const list = head in ROWS ? (p[ROWS[head as keyof typeof ROWS]] as unknown[] | undefined) : undefined;
  if (!list?.length || !rest.length) return { plain: '' };
  const v = at(list[list.length - 1], rest);
  return { plain: v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v) };
}

const VAR = /\{\{\s*([\w.\-]+)\s*\}\}/g;

// ---------------------------------------------------------------- rendering

type Json = unknown;
type Obj = Record<string, Json>;
const isObj = (v: Json): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const isHttp = (v: Json) => typeof v === 'string' && /^https?:\/\/\S+$/.test(v);

/** Replace {{variables}} in every string: as mrkdwn (escaped, with formatting) in mrkdwn text objects, else as plain text. */
function fill(v: Json, sub: (s: string, mrkdwn: boolean) => string, mrkdwn = false): Json {
  if (typeof v === 'string') return sub(v, mrkdwn);
  if (Array.isArray(v)) return v.map((x) => fill(x, sub));
  if (!isObj(v)) return v;
  const md = v.type === 'mrkdwn';
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x, sub, md && k === 'text')]));
}

/** A text object with something in it, cut to `max`; null when empty (Slack rejects empty text). */
function text(t: Json, max: number): Obj | null {
  if (!isObj(t) || typeof t.text !== 'string' || !t.text.trim()) return null;
  return t.text.length > max ? { ...t, text: t.text.slice(0, max) } : t;
}

/** A button with text and (when it has one) a working link; null otherwise. */
function button(b: Json): Obj | null {
  if (!isObj(b) || b.type !== 'button') return isObj(b) ? b : null;
  const t = text(b.text, 75);
  if (!t || ('url' in b && !isHttp(b.url))) return null;
  return { ...b, text: t };
}

/**
 * Make a rendered block fit Slack: cut text to its limits and leave out what would make Slack reject the message
 * (empty text, links that came out empty). Null drops the block.
 */
function tidy(b: Json): Obj | null {
  if (!isObj(b)) return null;
  switch (b.type) {
    case 'header': {
      const t = text(b.text, 150);
      return t ? { ...b, text: t } : null;
    }
    case 'section': {
      const t = text(b.text, 3000);
      const fields = Array.isArray(b.fields) ? b.fields.map((f) => text(f, 2000)).filter(Boolean).slice(0, 10) : [];
      const accessory = b.accessory === undefined ? undefined : button(b.accessory);
      if (!t && !fields.length) return null;
      const { text: _t, fields: _f, accessory: _a, ...rest } = b;
      return { ...rest, ...(t ? { text: t } : {}), ...(fields.length ? { fields } : {}), ...(accessory ? { accessory } : {}) };
    }
    case 'context': {
      const elements = Array.isArray(b.elements) ? b.elements.map((e) => (isObj(e) && e.type === 'image' ? (isHttp(e.image_url) ? e : null) : text(e, 3000))).filter(Boolean) : [];
      return elements.length ? { ...b, elements } : null;
    }
    case 'actions': {
      const elements = Array.isArray(b.elements) ? b.elements.map(button).filter(Boolean) : [];
      return elements.length ? { ...b, elements } : null;
    }
    case 'image':
      return isHttp(b.image_url) ? { ...b, alt_text: typeof b.alt_text === 'string' && b.alt_text.trim() ? b.alt_text.slice(0, 2000) : 'image' } : null;
    default:
      return b;
  }
}

/** The text Slack shows in notifications and where blocks can't be shown. */
export function fallbackText(p: TriggerWebhookPayload): string {
  if (p.kind === 'site_review' && p.siteReview) return `${p.test ? '[test] ' : ''}${p.siteReview.status === 'failed' ? '⚠️' : '🔎'} ${p.trigger.name}: ${describeReview(p.siteReview)}`;
  if (p.kind === 'competitor_watch' && p.competitorReport) return `${p.test ? '[test] ' : ''}${p.competitorReport.status === 'failed' ? '⚠️' : '🕵️'} ${p.trigger.name}: ${describeCompetitorReport(p.competitorReport)}`;
  if (p.kind === 'ai_visibility' && p.aiOutcome) return `${p.test ? '[test] ' : ''}${VERDICT_ICON[p.aiOutcome.verdict]} ${p.trigger.name}: ${describeAiOutcome(p.aiOutcome)}`;
  if (p.kind === 'executive_summary' && p.executiveSummary) return `${p.test ? '[test] ' : ''}${p.executiveSummary.status === 'failed' ? '⚠️' : '📊'} ${p.trigger.name}: ${describeExecutiveSummary(p.executiveSummary)}`;
  if (isAggregate(p)) return `${p.test ? '[test] ' : ''}${p.state === 'resolved' ? '✅ Resolved' : '🔔'} ${p.trigger.name}: ${describeAggregate(p)}`;
  return `🔔 ${p.test ? '[test] ' : ''}${p.trigger.name}: ${p.matches} matching ${NOUN[p.scope ?? 'events']}${p.matches === 1 ? '' : 's'}`;
}

/** The message of a notification designed with `template`. No blocks left after rendering: null. */
export function renderSlackTemplate(template: SlackTemplate, p: TriggerWebhookPayload): { text: string; blocks: Obj[] } | null {
  const vars = templateVars(p);
  const sub = (s: string, mrkdwn: boolean) => s.replace(VAR, (_, name: string) => {
    const v = lookup(name, vars, p);
    return mrkdwn ? v.mrkdwn ?? esc(v.plain) : v.plain;
  });
  const blocks = (fill(template.blocks, sub) as Json[]).map(tidy).filter((b): b is Obj => !!b).slice(0, 50);
  return blocks.length ? { text: fallbackText(p), blocks } : null;
}

/** The default message's design, as a template to start from. */
export function defaultSlackTemplate(kind: TriggerKind = 'match'): SlackTemplate {
  const md = (t: string) => ({ type: 'section', text: { type: 'mrkdwn', text: t } });
  return {
    blocks: [
      { type: 'header', text: { type: 'plain_text', text: '{{headline}}', emoji: true } },
      md('{{summary}}'),
      md(kind === 'match' ? '{{matches_list}}' : kind === 'site_review' ? '{{findings_list}}' : kind === 'ai_visibility' ? '{{outcome.summary}}' : kind === 'competitor_watch' ? '{{changes_list}}' : kind === 'executive_summary' ? '{{kpis_list}}' : '{{explanation}}'),
      ...(kind === 'executive_summary' ? [md('{{highlights_list}}')] : []),
      { type: 'actions', elements: [
        { type: 'button', text: { type: 'plain_text', text: kind === 'site_review' ? 'Open the review' : kind === 'ai_visibility' ? 'Open the opportunities' : kind === 'competitor_watch' || kind === 'executive_summary' ? 'Open the report' : 'Open in WGO' }, url: '{{url}}' },
        ...(kind === 'ai_visibility' ? [{ type: 'button', text: { type: 'plain_text', text: 'Pull request #{{pr.number}}' }, url: '{{pr.url}}' }] : []),
      ] },
    ],
  };
}

/** Slack Block Kit message for a notification: its trigger's design, or the default one. */
export function slackMessage(p: TriggerWebhookPayload, template?: SlackTemplate | null): { text: string; blocks: Obj[] } {
  const kind: TriggerKind = p.kind === 'site_review' && p.siteReview ? 'site_review' : p.kind === 'ai_visibility' && p.aiOutcome ? 'ai_visibility' : p.kind === 'competitor_watch' && p.competitorReport ? 'competitor_watch' : p.kind === 'executive_summary' && p.executiveSummary ? 'executive_summary' : isAggregate(p) ? 'threshold' : 'match';
  return (template && renderSlackTemplate(template, p)) ?? renderSlackTemplate(defaultSlackTemplate(kind), p)!;
}

// ---------------------------------------------------------------- validation

export const SLACK_BLOCK_TYPES = ['header', 'section', 'context', 'divider', 'actions', 'image', 'rich_text'] as const;
const MAX_TEMPLATE_BYTES = 20_000;

/** Why `v` isn't a usable SlackTemplate, or null. Slack checks the details when sending (and on "Send test"). */
export function slackTemplateProblem(v: unknown): string | null {
  if (!isObj(v) || !Array.isArray(v.blocks)) return 'A Slack message must be { "blocks": [...] }';
  if (!v.blocks.length) return 'A Slack message needs at least one block';
  if (v.blocks.length > 50) return 'Slack allows at most 50 blocks';
  for (const [i, b] of v.blocks.entries()) {
    if (!isObj(b) || typeof b.type !== 'string') return `Block ${i + 1} needs a "type"`;
    if (!(SLACK_BLOCK_TYPES as readonly string[]).includes(b.type)) return `Block ${i + 1}: "${b.type}" blocks aren't supported (use ${SLACK_BLOCK_TYPES.join(', ')})`;
  }
  if (JSON.stringify(v).length > MAX_TEMPLATE_BYTES) return 'The Slack message is too large (at most 20 KB of JSON)';
  return null;
}

// ---------------------------------------------------------------- samples ("Send test" and the designer's preview)

export function sampleEvent(now = new Date().toISOString()): AnalyticsEvent {
  return {
    id: crypto.randomUUID(), type: 'click', ts: now, sessionId: 'test', anonId: null, userId: null, url: null, path: '/example',
    title: null, referrer: null, selector: 'button#example', elementText: 'Example button', elementTag: 'button', trackName: 'example',
    errorMessage: null, errorStack: null, errorSource: null, fingerprint: null, httpMethod: null, httpUrl: null, httpRoute: null, httpStatus: null,
    durationMs: null, name: null, props: {}, browser: 'Chrome', os: 'macOS', device: 'desktop', country: 'SE', region: null, city: 'Stockholm', lat: null, lon: null, bot: null,
  };
}

/** One example matching row of `scope`. */
export function sampleRows(scope: FilterScope, now = new Date().toISOString()): Pick<TriggerWebhookPayload, 'events' | 'logs' | 'spans' | 'llmCalls'> {
  if (scope === 'llm') {
    return {
      events: [], llmCalls: [{
        traceId: '0'.repeat(32), spanId: '0'.repeat(16), parentSpanId: null, ts: now, service: 'example-service', kind: 'generation', operation: 'chat',
        provider: 'openai', model: 'gpt-4o-mini', function: 'example-chat', userId: 'user_42', conversationId: null, status: 'ok', error: null,
        finishReason: 'stop', inputTokens: 1200, outputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.00036, costSource: 'list',
        durationMs: 1840, ttftMs: 420, toolName: null,
      }],
    };
  }
  if (scope === 'logs') return { events: [], logs: [{ id: crypto.randomUUID(), ts: now, severityNumber: 17, severityText: 'ERROR', body: 'Example log message', service: 'example-service', traceId: null, spanId: null, attributes: {}, resource: {} }] };
  if (scope === 'spans') return { events: [], spans: [{ traceId: '0'.repeat(32), spanId: '0'.repeat(16), parentSpanId: null, name: 'GET /example', kind: 2, service: 'example-service', start: now, end: now, durationMs: 1234, statusCode: 2, statusMessage: 'Example failure', attributes: {}, resource: {}, events: [] }] };
  return { events: [sampleEvent(now)] };
}

/** What a threshold/anomaly trigger's test notification reports. */
export function sampleAggregate(t: { kind: TriggerKind; scope: FilterScope; metric: TriggerMetric | null; condition: TriggerWebhookPayload['condition'] | null; windowMinutes: number | null }, state: 'firing' | 'resolved' = 'firing'): Partial<TriggerWebhookPayload> {
  const c = t.condition;
  const value = state === 'resolved' ? (c && 'op' in c ? (c.op === 'above' ? Math.max(0, Math.floor(c.value / 2)) : c.value * 2 || 1) : 12) : c && 'op' in c ? (c.op === 'above' ? c.value * 1.5 || 1 : 0) : 42;
  return {
    events: [], logs: undefined, spans: undefined, kind: t.kind, state, value, metric: t.metric ?? undefined, condition: c ?? undefined,
    windowMinutes: t.windowMinutes ?? 60, baseline: c && 'op' in c ? null : { median: 12, low: 8, high: 17, days: 7 },
    ...(t.scope === 'events' ? { explanation: 'Example: 80% of the increase is on /checkout, which was 10% of the total before. It started around 14:05 UTC, 2 minutes after release 1.4.2 was first seen.' } : {}),
  };
}

/** What a site_review trigger's test notification reports: an example review of `origin`. */
export function sampleSiteReview(origin: string | null, status: 'done' | 'failed' = 'done'): Pick<TriggerWebhookPayload, 'kind' | 'siteReview' | 'events'> {
  const o = origin ?? 'https://www.example.com';
  return {
    kind: 'site_review', events: [],
    siteReview: {
      id: '00000000-0000-0000-0000-000000000000', status, trigger: 'scheduled', origin: o, pages: status === 'failed' ? 0 : 24,
      found: status === 'failed' ? 0 : 6, stillOpen: status === 'failed' ? 0 : 7, resolved: status === 'failed' ? 0 : 1,
      overview: status === 'failed' ? null : 'Example: the pricing page loses most visitors before the plans table, and four pages have typos.',
      error: status === 'failed' ? 'Example: no page of the site could be read (the home page answered 503)' : null,
      findings: status === 'failed' ? [] : [
        { id: '00000000-0000-0000-0000-000000000001', title: 'Most visitors never reach the plans table', severity: 'high', category: 'conversion', path: '/pricing' },
        { id: '00000000-0000-0000-0000-000000000002', title: 'The hero image is a 2.4 MB PNG', severity: 'medium', category: 'performance', path: '/' },
        { id: '00000000-0000-0000-0000-000000000003', title: 'Typo in the introduction: “Recieve”', severity: 'low', category: 'language', path: '/docs/getting-started' },
      ],
    },
  };
}

/** What a competitor_watch trigger's test notification reports: an example report. */
export function sampleCompetitorReport(status: 'done' | 'failed' = 'done'): Pick<TriggerWebhookPayload, 'kind' | 'competitorReport' | 'events'> {
  const failed = status === 'failed';
  return {
    kind: 'competitor_watch', events: [],
    competitorReport: {
      id: '00000000-0000-0000-0000-000000000000', status, trigger: 'scheduled', baseline: false, competitors: 5, changes: failed ? 0 : 7,
      headline: failed ? null : 'Example: Acme cut its Pro plan to $19 and launched a Slack integration',
      summary: failed ? null : 'Example: **Acme** lowered the price of its Pro plan from $29 to $19 per month and now advertises a Slack integration. **Globex** removed its free plan.',
      error: failed ? 'Example: none of the competitors’ sites could be read' : null,
      top: failed ? [] : [
        { competitor: 'Acme', type: 'changed', kind: 'pricing', text: 'Pro plan now $19 per month (was $29)', importance: 'high', url: 'https://www.example.com/pricing' },
        { competitor: 'Acme', type: 'added', kind: 'integration', text: 'Slack integration', importance: 'medium', url: 'https://www.example.com/integrations' },
        { competitor: 'Globex', type: 'removed', kind: 'offer', text: 'Free plan', importance: 'medium', url: 'https://www.example.com/pricing' },
      ],
    },
  };
}

/** What an executive_summary trigger's test notification reports: an example run. */
export function sampleExecutiveSummary(status: 'done' | 'failed' = 'done'): Pick<TriggerWebhookPayload, 'kind' | 'executiveSummary' | 'events'> {
  const failed = status === 'failed';
  const k = (id: string, label: string, unit: SummaryKpi['unit'], better: SummaryKpi['better'], value: number, previous: number): SummaryKpi => {
    const delta = value - previous, change = previous ? delta / previous : null;
    const trend = Math.abs(change ?? 0) < 0.02 && unit !== 'percent' ? 'flat' : delta > 0 ? 'up' : 'down';
    return { id, label, unit, better, value, previous, delta, change, trend, verdict: trend === 'flat' ? 'neutral' : (trend === 'up') === (better === 'up') ? 'good' : 'bad' };
  };
  return {
    kind: 'executive_summary', events: [],
    executiveSummary: {
      summaryId: '00000000-0000-0000-0000-000000000000', name: 'Example: Weekly summary', runId: '00000000-0000-0000-0000-000000000001', status,
      range: 'last_week', period: { from: '2026-12-07T00:00:00.000Z', to: '2026-12-14T00:00:00.000Z' }, previous: { from: '2026-11-30T00:00:00.000Z', to: '2026-12-07T00:00:00.000Z' },
      periodLabel: '7–13 Dec 2026',
      kpis: failed ? [] : [
        k('traffic.visitors', 'Visitors', 'count', 'up', 4210, 3760), k('traffic.bounce_rate', 'Bounce rate', 'percent', 'down', 0.41, 0.432),
        k('seo.clicks', 'Search clicks', 'count', 'up', 1830, 1550), k('ai_visibility.mentioned', 'Mention rate', 'percent', 'up', 0.34, 0.29),
      ],
      highlights: failed ? [] : ['Example: Search clicks up 18% to 1,830', 'Example: Mention rate in AI answers up 5 points to 34%', 'Example: chatgpt.com up 120% to 220 in top referrers'],
      error: failed ? 'Example: the project’s data couldn’t be read' : null,
    },
  };
}

/** What an ai_visibility trigger's test notification reports: an example measurement. */
export function sampleAiOutcome(verdict: AiOutcomeNotice['verdict'] = 'improved'): Pick<TriggerWebhookPayload, 'kind' | 'aiOutcome' | 'events'> {
  const day = 86_400_000;
  const deployed = Date.now() - 28 * day;
  const iso = (t: number) => new Date(t).toISOString();
  const r = (numerator: number, denominator: number) => ({ numerator, denominator, rate: Math.round((numerator / denominator) * 1e4) / 1e4 });
  const after = verdict === 'improved' ? r(38, 112) : verdict === 'regressed' ? r(4, 112) : r(14, 112);
  return {
    kind: 'ai_visibility', events: [],
    aiOutcome: {
      findingId: '00000000-0000-0000-0000-000000000000', title: 'Example: AI answers about “care” name a competitor, not the brand', path: '/',
      prNumber: 57, prUrl: 'https://github.com/example/site/pull/57', deployedAt: iso(deployed), release: '2026.11.06-2', verdict,
      summary: `Example: ${verdict === 'improved' ? 'Improved' : verdict === 'regressed' ? 'Worse' : 'No clear change'} after the deployment. Of the answers to the finding's 4 questions, ${Math.round((after.numerator / 112) * 100)}% named the brand in the 28 days after the deployment and 12% in the 28 days before (${after.numerator}/112, was 13/108). Control questions in other topics: 31% before, 33% after (9 questions). This shows what changed after the deployment, not that the change caused it.`,
      measurement: {
        measuredAt: iso(Date.now()), final: true, days: 28, before: { from: iso(deployed - 28 * day), to: iso(deployed) }, after: { from: iso(deployed), to: iso(deployed + 28 * day) },
        metric: 'mentioned', scope: 'questions', target: { questions: 4, before: r(13, 108), after }, control: { questions: 9, before: r(78, 252), after: r(84, 254) },
        verdict, z: verdict === 'improved' ? 3.1 : verdict === 'regressed' ? -2.4 : 0.4,
        confounders: { modelChanges: [], questionEdits: { added: 0, removed: 0, edited: 0, target: 0 } }, visits: null,
      },
    },
  };
}
