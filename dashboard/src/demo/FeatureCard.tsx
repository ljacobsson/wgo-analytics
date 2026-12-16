import { Lock } from 'lucide-react';
import { featureFor, featureShot } from './features';

const W = 420; // the card's width; its screenshot is 16:10
const H = 400; // about its height, to keep it in the window

/**
 * The card a demo shows on a menu item it doesn't include: a screenshot of the page and what it does. Beside the item,
 * or under it when there's no room on the right (the phone menu), always inside the window.
 */
export function FeatureCard({ id, anchor }: { id: string; anchor: DOMRect }) {
  const feature = featureFor(id);
  const vw = window.innerWidth, vh = window.innerHeight;
  const width = Math.min(W, vw - 16);
  const beside = anchor.right + 12 + width <= vw;
  const left = beside ? anchor.right + 12 : Math.max(8, Math.min(anchor.left, vw - width - 8));
  const top = beside ? Math.max(8, Math.min(anchor.top - 40, vh - H - 8)) : Math.min(anchor.bottom + 6, Math.max(8, vh - H - 8));
  return (
    <div role="tooltip" style={{ top, left, width }}
      className="feature-card pointer-events-none fixed z-[60] overflow-hidden rounded-xl border border-[var(--line-strong)] bg-[var(--raised)] shadow-[0_30px_70px_-20px_rgba(0,0,0,.75)]">
      {feature?.shot && (
        <div className="aspect-[16/10] overflow-hidden border-b border-line bg-[var(--hl)]">
          <img src={featureShot(feature.id)} alt="" width={960} height={600} className="h-full w-full object-cover object-left-top" />
        </div>
      )}
      <div className="space-y-1.5 p-4">
        <p className="text-[14px] font-semibold">{feature?.title ?? 'Not in the demo'}</p>
        {feature && <p className="text-[12.5px] leading-relaxed text-muted">{feature.text}</p>}
        <p className="flex items-center gap-1.5 pt-1 text-[11.5px] text-faint"><Lock size={11} />Not included in the demo</p>
      </div>
    </div>
  );
}
