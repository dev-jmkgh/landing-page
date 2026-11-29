'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState, type CSSProperties, type PointerEvent } from 'react';
import type { AdminArea } from '@/components/admin/AdminNav';
import { Icon, type IconName } from '@/components/ui/Icon';
import { AREA_META } from './areas';

/**
 * "What needs you now": a carousel of live counts, one card each — approvals waiting,
 * requests to answer, follow-ups due — each opening the list behind its number.
 *
 * One card on a phone, two on a laptop, three on a wide screen. It moves on by itself
 * every few seconds, and stops for anyone who asked for less motion, while the pointer or
 * keyboard focus is on it, while the tab is hidden, and when paused with its own button
 * (WCAG 2.2.2). Swipe on a touch screen; the arrows and dots everywhere. Cards out of view
 * are `inert`, so Tab never lands on a link nobody can see.
 */

export type NowSlide = {
  id: string;
  area: Exclude<AdminArea, 'home'>;
  icon: IconName;
  value: number;
  /** What the number counts: "Approvals waiting for you". */
  label: string;
  /** One line more: "2 new · 1 in progress". */
  detail: string;
  href: string;
  /** The link's words: "Open approvals". */
  cta: string;
  /** Overdue, or otherwise worth doing first: shown first, marked. */
  urgent?: boolean;
};

const AUTOPLAY_MS = 7000;
const SWIPE_PX = 40;

function perViewFor(width: number): number {
  if (width < 640) return 1;
  if (width < 1100) return 2;
  return 3;
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    const query = window.matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => setReduced(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return reduced;
}

export function NowCarousel({ slides, loading }: { slides: NowSlide[]; loading: boolean }) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const [perView, setPerView] = useState(1);
  const [index, setIndex] = useState(0);
  const [paused, setPaused] = useState(false);
  const [hovering, setHovering] = useState(false);
  const [focused, setFocused] = useState(false);
  const [hidden, setHidden] = useState(false);
  const reducedMotion = usePrefersReducedMotion();
  const swipeFrom = useRef<number | null>(null);

  // How many cards fit, from the carousel's own width (it sits in a column, not the window).
  useEffect(() => {
    const node = viewportRef.current;
    if (!node) return;
    const observer = new ResizeObserver(([entry]) => setPerView(perViewFor(entry?.contentRect.width ?? 0)));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const onVisibility = () => setHidden(document.visibilityState === 'hidden');
    onVisibility();
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  const count = slides.length;
  const positions = Math.max(1, count - perView + 1);
  const current = Math.min(index, positions - 1);
  const playing = !reducedMotion && !paused && !hovering && !focused && !hidden && positions > 1;

  const go = useCallback((next: number) => setIndex(((next % positions) + positions) % positions), [positions]);

  useEffect(() => {
    if (!playing) return;
    const timer = window.setInterval(() => setIndex((value) => (Math.min(value, positions - 1) + 1) % positions), AUTOPLAY_MS);
    return () => window.clearInterval(timer);
  }, [playing, positions]);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== 'mouse') swipeFrom.current = event.clientX;
  };
  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    const from = swipeFrom.current;
    swipeFrom.current = null;
    if (from === null) return;
    const moved = event.clientX - from;
    if (Math.abs(moved) >= SWIPE_PX) go(current + (moved < 0 ? 1 : -1));
  };

  const trackStyle = { '--per-view': perView, '--index': current } as CSSProperties;

  return (
    <section
      className="now-carousel"
      aria-roledescription="carousel"
      aria-labelledby="now-carousel-title"
      onMouseEnter={() => setHovering(true)}
      onMouseLeave={() => setHovering(false)}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false);
      }}
      onKeyDown={(event) => {
        if (event.target instanceof HTMLElement && event.target.closest('a')) return;
        if (event.key === 'ArrowRight') go(current + 1);
        else if (event.key === 'ArrowLeft') go(current - 1);
      }}
    >
      <div className="now-carousel__head">
        <div>
          <h2 className="now-carousel__title" id="now-carousel-title">
            What needs you now
          </h2>
          <p className="now-carousel__sub">Live from your apps. Each card opens the list behind its number.</p>
        </div>
        {positions > 1 ? (
          <div className="now-carousel__controls">
            {!reducedMotion ? (
              <button
                type="button"
                className="now-carousel__button"
                aria-label={paused ? 'Play the cards' : 'Pause the cards'}
                onClick={() => setPaused((value) => !value)}
              >
                {paused ? <PlayGlyph /> : <PauseGlyph />}
              </button>
            ) : null}
            <button type="button" className="now-carousel__button" aria-label="Previous cards" onClick={() => go(current - 1)}>
              <Icon name="chevronLeft" size={18} />
            </button>
            <button type="button" className="now-carousel__button" aria-label="Next cards" onClick={() => go(current + 1)}>
              <Icon name="chevronRight" size={18} />
            </button>
          </div>
        ) : null}
      </div>

      <div
        className="now-carousel__viewport"
        ref={viewportRef}
        aria-live={playing ? 'off' : 'polite'}
        onPointerDown={onPointerDown}
        onPointerUp={onPointerUp}
        onPointerCancel={() => {
          swipeFrom.current = null;
        }}
      >
        {loading && count === 0 ? (
          <div className="now-carousel__track" style={trackStyle}>
            {[0, 1, 2].map((key) => (
              <div key={key} className="now-slide now-slide--skeleton" aria-hidden="true" />
            ))}
          </div>
        ) : count === 0 ? (
          <div className="now-empty">
            <span className="now-empty__icon" aria-hidden="true">
              <Icon name="check" size={22} />
            </span>
            <p className="now-empty__title">Nothing needs you right now</p>
            <p className="now-empty__text">New approvals, requests and follow-ups will show here as they come in.</p>
          </div>
        ) : (
          <div className="now-carousel__track" style={trackStyle}>
            {slides.map((slide, position) => {
              const visible = position >= current && position < current + perView;
              const clear = slide.value === 0;
              return (
                <article
                  key={slide.id}
                  className="now-slide"
                  data-area={slide.area}
                  data-state={clear ? 'clear' : slide.urgent ? 'urgent' : 'due'}
                  role="group"
                  aria-roledescription="slide"
                  aria-label={`${position + 1} of ${count}: ${slide.label}`}
                  inert={!visible || undefined}
                >
                  <div className="now-slide__top">
                    <span className="now-slide__icon" aria-hidden="true">
                      <Icon name={slide.icon} size={20} />
                    </span>
                    <span className="now-slide__app">{AREA_META[slide.area].title}</span>
                    {slide.urgent && !clear ? <span className="now-slide__flag">Needs attention</span> : null}
                  </div>
                  <p className="now-slide__value">{slide.value.toLocaleString('en-IN')}</p>
                  <h3 className="now-slide__label">{slide.label}</h3>
                  <p className="now-slide__detail">{clear ? 'All caught up.' : slide.detail}</p>
                  <Link className="now-slide__cta" href={slide.href}>
                    {slide.cta}
                    <Icon name="arrowRight" size={16} />
                  </Link>
                </article>
              );
            })}
          </div>
        )}
      </div>

      {positions > 1 ? (
        <div className="now-carousel__dots" role="group" aria-label="Choose cards">
          {Array.from({ length: positions }, (_, position) => (
            <button
              key={position}
              type="button"
              className="now-carousel__dot"
              aria-label={`Show cards ${position + 1} of ${positions}`}
              aria-current={position === current ? 'true' : undefined}
              onClick={() => go(position)}
            />
          ))}
        </div>
      ) : null}
    </section>
  );
}

function PauseGlyph() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">
      <rect x="6.5" y="5" width="3.6" height="14" rx="1" />
      <rect x="13.9" y="5" width="3.6" height="14" rx="1" />
    </svg>
  );
}

function PlayGlyph() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">
      <path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.4-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5Z" />
    </svg>
  );
}
