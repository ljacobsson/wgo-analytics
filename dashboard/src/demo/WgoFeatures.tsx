import { forwardRef, useEffect, useRef, type CSSProperties, type ReactNode } from 'react';
import { ArrowRight, Github, RotateCcw, ShieldCheck } from 'lucide-react';
import type { DemoState } from '../api/contract';
import { isDemoPage } from '../lib/demo';
import { demoTrack } from '../lib/demoTrack';
import { FEATURE_GROUPS, featureShot, type Feature } from './features';

/** The features with no page of their own, drawn with an icon instead of a screenshot. */
const ICONS: Record<string, ReactNode> = { privacy: <ShieldCheck size={22} />, 'open-source': <Github size={22} /> };

/**
 * Everything WGO does, under a shared replay's stage (demo/ReplayStage.tsx scrolls here when the replay ends): every
 * page with a screenshot and a sentence or two, then what WGO does outside the dashboard, then the way to get it.
 * Cards come in as they scroll into view.
 */
export const WgoFeatures = forwardRef<HTMLElement, { st: DemoState; onAgain: () => void }>(function WgoFeatures({ st, onAgain }, ref) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = box.current;
    if (!root) return;
    let seen = false;
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        e.target.classList.add('is-in');
        io.unobserve(e.target);
        if (!seen) { seen = true; demoTrack('demo_replay_features_viewed'); }
      }
    }, { rootMargin: '0px 0px -8% 0px' });
    root.querySelectorAll('.feature-reveal').forEach((el) => io.observe(el));
    return () => io.disconnect();
  }, []);

  return (
    <section ref={ref} aria-labelledby="wgo-features" className="relative border-t border-line">
      <div ref={box} className="mx-auto max-w-[1500px] px-4 pb-20 pt-14 lg:px-8">
        <header className="feature-reveal mx-auto max-w-[760px] text-center">
          <p className="text-[12.5px] font-medium uppercase tracking-[.14em] text-faint">What you just watched is a part of it</p>
          <h2 id="wgo-features" className="mt-3 text-[30px] font-semibold tracking-[-.02em] sm:text-[38px]">Everything WGO does</h2>
          <p className="mt-3 text-[15px] leading-relaxed text-muted">
            Web analytics, session recordings, error tracking, OpenTelemetry and AI agents, in one open-source install on your own AWS account.
          </p>
        </header>

        {FEATURE_GROUPS.map((g) => (
          <div key={g.name} className="mt-14">
            <h3 className="feature-reveal mb-4 text-[13px] font-semibold uppercase tracking-[.12em] text-faint">{g.name}</h3>
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {g.items.map((x, i) => <Card key={x.id} f={x} i={i} />)}
            </div>
          </div>
        ))}

        <div className="feature-reveal mt-16 flex flex-col items-center gap-4 text-center">
          <p className="max-w-[560px] text-[15px] text-muted">See your real visitors’ behaviour and your site’s performance.</p>
          <div className="flex flex-wrap justify-center gap-3">
            <a href={st.links.getStarted} target="_blank" rel="noopener noreferrer" onClick={() => demoTrack('demo_cta_clicked', { target: 'get-started', from: 'features', replay: true })}
              className="inline-flex items-center gap-2 rounded-lg grad-bg px-5 py-2.5 text-[14px] font-medium text-white shadow-[0_10px_30px_-8px_rgba(124,108,240,.7)] hover:brightness-110">
              Get started<ArrowRight size={15} />
            </a>
            <a href={st.links.selfHost} target="_blank" rel="noopener noreferrer" onClick={() => demoTrack('demo_cta_clicked', { target: 'self-host', from: 'features', replay: true })}
              className="inline-flex items-center gap-2 rounded-lg border border-[var(--line-strong)] bg-[var(--hl)] px-5 py-2.5 text-[14px] font-medium hover:bg-[var(--line)]">
              <Github size={15} />View on GitHub
            </a>
            <button onClick={onAgain} className="inline-flex items-center gap-2 rounded-lg px-4 py-2.5 text-[14px] font-medium text-muted hover:text-fg cursor-pointer">
              <RotateCcw size={14} />Watch again
            </button>
          </div>
        </div>
      </div>
    </section>
  );
});

function Card({ f, i }: { f: Feature; i: number }) {
  return (
    <div className="feature-reveal" style={{ '--i': i % 4 } as CSSProperties}><article
      className="group flex h-full flex-col overflow-hidden rounded-xl border border-line bg-[var(--raised)] transition-[border-color,transform,box-shadow] duration-300 hover:-translate-y-0.5 hover:border-[var(--line-strong)] hover:shadow-[0_24px_50px_-28px_rgba(0,0,0,.8)]">
      {f.shot ? (
        <div className="aspect-[16/10] overflow-hidden border-b border-line bg-[var(--hl)]">
          <img src={featureShot(f.id)} alt="" width={960} height={600} loading="lazy" decoding="async"
            className="h-full w-full object-cover object-left-top transition-transform duration-500 group-hover:scale-[1.03]" />
        </div>
      ) : (
        <div className="grid h-[88px] place-items-center border-b border-line bg-[radial-gradient(closest-side,color-mix(in_srgb,var(--accent)_16%,transparent),transparent)] text-accent">
          {ICONS[f.id]}
        </div>
      )}
      <div className="flex flex-1 flex-col gap-1.5 p-4">
        <p className="flex items-center gap-2 text-[14.5px] font-semibold">
          {f.title}
          {f.shot && isDemoPage(f.id) && <span className="rounded-full border border-line px-1.5 py-px text-[10.5px] font-medium text-faint">In this demo</span>}
        </p>
        <p className="text-[13px] leading-relaxed text-muted">{f.text}</p>
      </div>
    </article></div>
  );
}
