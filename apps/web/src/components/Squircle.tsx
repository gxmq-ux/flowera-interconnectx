import { createElement, useCallback, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';

/**
 * Superellipse corner path. Each corner follows |x|^n + |y|^n = 1 (n = 4 to 5), so curvature eases
 * continuously into the straight edges instead of jumping at the tangent point as a circular
 * border-radius does. Corner size is absolute (px), so 1x1, 2x1 and 1x2 modules stay balanced.
 */
export function squirclePath(w: number, h: number, radius: number, n = 4.6, steps = 14): string {
  const r = Math.max(0, Math.min(radius, w / 2, h / 2));
  if (r === 0 || w <= 0 || h <= 0) return `M0,0H${w}V${h}H0Z`;
  const e = 2 / n;
  const f = (v: number) => v.toFixed(2);
  const seg = (cx: number, cy: number, a0: number) => {
    const out: string[] = [];
    for (let i = 0; i <= steps; i++) {
      const t = a0 + (i / steps) * (Math.PI / 2);
      const c = Math.cos(t), s = Math.sin(t);
      out.push(`${f(cx + r * Math.sign(c) * Math.abs(c) ** e)},${f(cy + r * Math.sign(s) * Math.abs(s) ** e)}`);
    }
    return out;
  };
  // In screen space (y down) angles: -90 = up, 0 = right, 90 = down, 180 = left.
  const d = [
    ...seg(w - r, r, -Math.PI / 2),      // top-right: up -> right
    ...seg(w - r, h - r, 0),             // bottom-right: right -> down
    ...seg(r, h - r, Math.PI / 2),       // bottom-left: down -> left
    ...seg(r, r, Math.PI),               // top-left: left -> up
  ];
  return `M${d.join('L')}Z`;
}

interface SquircleProps {
  as?: keyof HTMLElementTagNameMap;
  radius?: number;
  className?: string;
  style?: CSSProperties;
  children?: ReactNode;
  /** Liquid Glass optical stack (default) or a plain opaque ink/canvas surface. */
  variant?: 'glass' | 'ink' | 'plain';
  /** Enables the pointer-tracked specular highlight. */
  interactive?: boolean;
  onClick?: () => void;
  'aria-label'?: string;
  role?: string;
  onDragOver?: React.DragEventHandler;
  onDragLeave?: React.DragEventHandler;
  onDrop?: React.DragEventHandler;
}

export function Squircle({
  as = 'div', radius = 28, className = '', style, children, variant = 'glass', interactive = true, ...rest
}: SquircleProps) {
  const ref = useRef<HTMLElement | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const uid = useId().replace(/:/g, '');

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => {
      const b = entry.borderBoxSize?.[0];
      const w = b ? b.inlineSize : el.offsetWidth;
      const h = b ? b.blockSize : el.offsetHeight;
      setSize((s) => (Math.abs(s.w - w) < 0.5 && Math.abs(s.h - h) < 0.5 ? s : { w, h }));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const onMove = useCallback((e: React.PointerEvent) => {
    if (!interactive || e.pointerType !== 'mouse') return;
    const el = ref.current!;
    const r = el.getBoundingClientRect();
    el.style.setProperty('--mx', `${e.clientX - r.left}px`);
    el.style.setProperty('--my', `${e.clientY - r.top}px`);
  }, [interactive]);

  const d = size.w ? squirclePath(size.w, size.h, radius * 1.45) : '';
  const clip = d ? `path('${d}')` : undefined;

  return (
    <div className={`sq sq--${variant} ${className}`} style={style}>
      {variant !== 'plain' && d && (
        <svg className="sq__shadow" width={size.w} height={size.h} aria-hidden="true" style={{ overflow: 'visible' }}>
          <defs>
            <filter id={`f${uid}`} x="-30%" y="-30%" width="160%" height="180%"><feGaussianBlur stdDeviation="14" /></filter>
            <mask id={`m${uid}`} maskUnits="userSpaceOnUse" x={-80} y={-80} width={size.w + 160} height={size.h + 160}>
              <rect x={-80} y={-80} width={size.w + 160} height={size.h + 160} fill="#fff" />
              <path d={d} fill="#000" />
            </mask>
          </defs>
          <g mask={`url(#m${uid})`}>
            <path
              d={d}
              transform={`translate(${size.w / 2} ${size.h / 2 + 12}) scale(${Math.max(0.5, (size.w - 24) / size.w)} ${Math.max(0.5, (size.h - 24) / size.h)}) translate(${-size.w / 2} ${-size.h / 2})`}
              className="sq__shadow-path"
              filter={`url(#f${uid})`}
            />
          </g>
        </svg>
      )}
      {createElement(
        as,
        {
          ref,
          className: 'sq__body',
          style: { clipPath: clip, WebkitClipPath: clip } as CSSProperties,
          onPointerMove: onMove,
          ...rest,
        },
        children,
      )}
      {variant === 'glass' && d && (
        <svg className="sq__rim" width={size.w} height={size.h} aria-hidden="true">
          <defs>
            <linearGradient id={`g${uid}`} x1="0" y1="0" x2={size.w} y2={size.h} gradientUnits="userSpaceOnUse">
              <stop offset="0" stopColor="var(--glass-rim-hi)" />
              <stop offset="0.38" stopColor="var(--glass-rim-hi)" stopOpacity="0.35" />
              <stop offset="0.62" stopColor="var(--glass-rim-lo)" stopOpacity="0.5" />
              <stop offset="1" stopColor="var(--glass-rim-lo)" />
            </linearGradient>
          </defs>
          <path d={d} fill="none" stroke={`url(#g${uid})`} strokeWidth="2" />
        </svg>
      )}
    </div>
  );
}
