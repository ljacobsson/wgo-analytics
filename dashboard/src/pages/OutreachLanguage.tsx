import { useAiSearchSettings } from '../api/hooks';
import { useProject } from '../lib/project';

/** Languages offered for outreach posts; the brand's AI search languages and the current value are added. */
const COMMON = ['en', 'en-GB', 'en-US', 'sv', 'nb', 'da', 'fi', 'is', 'de', 'nl', 'fr', 'es', 'it', 'pt', 'pt-BR', 'pl', 'cs', 'et', 'lv', 'lt', 'uk', 'tr', 'ar', 'hi', 'ja', 'ko', 'zh-CN'];

const names = typeof Intl !== 'undefined' && 'DisplayNames' in Intl ? new Intl.DisplayNames(['en'], { type: 'language' }) : null;
export const languageLabel = (tag: string) => names?.of(tag) ?? tag;

/** A language picker: Automatic (null), the brand's languages, then common ones, by name. */
export function LanguageSelect({ value, onChange, disabled, automatic = 'Automatic: the language of your pages' }: {
  value: string | null; onChange: (v: string | null) => void; disabled?: boolean; automatic?: string;
}) {
  const { project } = useProject();
  const ai = useAiSearchSettings(project.id);
  const brand = (ai.data?.languages ?? []).filter(Boolean);
  const rest = [...new Set([...COMMON, ...(value ? [value] : [])])].filter((t) => !brand.includes(t))
    .sort((a, b) => languageLabel(a).localeCompare(languageLabel(b)));
  return (
    <select className="field !w-auto !py-1" value={value ?? ''} disabled={disabled} onChange={(e) => onChange(e.target.value || null)}>
      <option value="">{automatic}</option>
      {brand.length > 0 && <optgroup label="Your AI search languages">{brand.map((t) => <option key={t} value={t}>{languageLabel(t)}</option>)}</optgroup>}
      <optgroup label={brand.length ? 'Other languages' : 'Languages'}>{rest.map((t) => <option key={t} value={t}>{languageLabel(t)}</option>)}</optgroup>
    </select>
  );
}
