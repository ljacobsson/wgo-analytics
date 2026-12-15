import { useState } from 'react';
import type { CompetitorWatchSettingsInput, CompetitorWatchState, SiteSchedule } from '../../api/contract';
import { useSaveCompetitorSettings } from '../../api/competitors';
import { useProject } from '../../lib/project';
import { Button, Card, CardHeader, Field, Segmented, useToast } from '../../ui/kit';
import { dayTime, usd } from './shared';

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** When competitors are checked, how many pages of each are read, and the monthly cap. */
export function SettingsCard({ state }: { state: CompetitorWatchState }) {
  const { project } = useProject();
  const save = useSaveCompetitorSettings(project.id);
  const toast = useToast();
  const s = state.settings;
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const [x, setX] = useState({ schedule: s.schedule, weekday: s.weekday, monthday: s.monthday, hour: s.hour, maxPages: String(s.maxPages), capUsd: s.capUsd == null ? '' : String(s.capUsd) });
  const set = (p: Partial<typeof x>) => setX((v) => ({ ...v, ...p }));
  const ro = !state.canManage;
  const body: Partial<CompetitorWatchSettingsInput> = {
    schedule: x.schedule, weekday: x.weekday, monthday: x.monthday, hour: x.hour, tz, maxPages: Number(x.maxPages), capUsd: x.capUsd.trim() ? Number(x.capUsd) : null,
  };
  const dirty = JSON.stringify(body) !== JSON.stringify({ schedule: s.schedule, weekday: s.weekday, monthday: s.monthday, hour: s.hour, tz: s.tz, maxPages: s.maxPages, capUsd: s.capUsd });
  const per = state.estimate.perCompetitorUsd;
  const n = state.competitors.length;
  return (
    <Card>
      <CardHeader title="Schedule and cost"
        sub={state.settings.nextRunAt ? `The next check is ${dayTime(state.settings.nextRunAt)}.` : s.schedule === 'off' ? 'Competitors are only checked when you click Check now.' : 'The schedule starts with the first check.'} />
      <div className="space-y-4 border-t border-line px-4 py-4">
        <div className="flex flex-wrap items-end gap-3">
          <Field label="Check">
            <Segmented<SiteSchedule> value={x.schedule} onChange={(v) => !ro && set({ schedule: v })}
              options={[{ value: 'off', label: 'Off' }, { value: 'daily', label: 'Daily' }, { value: 'weekly', label: 'Weekly' }, { value: 'monthly', label: 'Monthly' }]} />
          </Field>
          {x.schedule === 'weekly' && (
            <Field label="Day"><select className="field !w-auto" disabled={ro} value={x.weekday} onChange={(e) => set({ weekday: Number(e.target.value) })}>{WEEKDAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}</select></Field>
          )}
          {x.schedule === 'monthly' && (
            <Field label="Day of the month"><select className="field !w-auto" disabled={ro} value={x.monthday} onChange={(e) => set({ monthday: Number(e.target.value) })}>{Array.from({ length: 28 }, (_, i) => <option key={i} value={i + 1}>{i + 1}</option>)}</select></Field>
          )}
          {x.schedule !== 'off' && (
            <Field label={`At (${tz})`}><select className="field !w-auto" disabled={ro} value={x.hour} onChange={(e) => set({ hour: Number(e.target.value) })}>{Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{String(h).padStart(2, '0')}:00</option>)}</select></Field>
          )}
        </div>
        <div className="flex flex-wrap items-end gap-3">
          <Field label="Pages per competitor" hint="3 to 25. More pages notice more, and cost more on a first look.">
            <input className="field !w-24" type="number" min={3} max={25} disabled={ro} value={x.maxPages} onChange={(e) => set({ maxPages: e.target.value })} />
          </Field>
          <Field label="Monthly cap (USD)" hint="Empty: no cap. At the cap, checks still find changed prices and new pages, without the model.">
            <input className="field !w-28" type="number" min={0.5} step={0.5} disabled={ro} value={x.capUsd} placeholder="No cap" onChange={(e) => set({ capUsd: e.target.value })} />
          </Field>
        </div>
        <p className="text-[12px] text-muted">
          Runs on {state.model}. This month: {usd(state.usage.spentUsd)}{state.usage.capUsd != null ? ` of ${usd(state.usage.capUsd)}` : ''}.
          {per != null && n > 0 && ` A first look costs up to about ${usd(per * n + (state.estimate.digestUsd ?? 0))} for ${n} competitor${n === 1 ? '' : 's'}; after that, only competitors whose pages changed cost anything, and a check where nothing changed is free.`}
        </p>
        {!ro && (
          <div className="flex justify-end">
            <Button variant="primary" disabled={!dirty || save.isPending} onClick={() => save.mutate(body, {
              onSuccess: () => toast({ title: 'Saved', tone: 'good' }),
              onError: (e) => toast({ title: 'Couldn’t save', body: (e as Error).message, tone: 'bad' }),
            })}>Save</Button>
          </div>
        )}
      </div>
    </Card>
  );
}
