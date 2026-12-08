import { useEffect, useMemo, useRef, useState } from 'react';
import type { Overview } from '../api/types';
import { formatNumber } from '../lib/format';
import { Segmented } from './ui';

type Day = Overview['daily'][number];
// Ordem de empilhar: o que mais importa investigar (falhas) fica na base, comparável de um dia para o outro.
const SERIES = [
  { key: 'failed', label: 'Falhas', color: 'var(--st-failed-dot)' },
  { key: 'partial', label: 'Parciais', color: 'var(--st-partial-dot)' },
  { key: 'ok', label: 'Sucesso', color: 'var(--st-ok-dot)' },
  { key: 'other', label: 'Outros', color: 'var(--faint)' },
] as const;

const H = 188; // altura da área de barras
const AXIS = 26; // faixa do eixo X (conta na altura do contêiner)
const PAD_L = 34;
const MAX_BAR = 24;
const GAP = 2;
const MIN_SEG = 3; // nenhuma falha "some": segmentos > 0 têm ao menos 3px

/** Máximo do eixo com 4 divisões de valor inteiro (ex.: 28 -> 32 = 4 × 8). */
function niceMax(v: number): number {
  const raw = Math.max(1, Math.ceil(v / 4));
  const pow = 10 ** Math.floor(Math.log10(raw));
  for (const m of [1, 2, 3, 4, 5, 6, 8, 10]) if (m * pow >= raw) return m * pow * 4;
  return 10 * pow * 4;
}
const dm = (ymd: string) => `${ymd.slice(8, 10)}/${ymd.slice(5, 7)}`;
const weekday = (ymd: string) => {
  const w = new Date(`${ymd}T12:00:00Z`).toLocaleDateString('pt-BR', { weekday: 'long', timeZone: 'UTC' });
  return w.charAt(0).toUpperCase() + w.slice(1);
};
const total = (d: Day) => d.ok + d.partial + d.failed + d.other;

export function RunsChart({ daily }: { daily: Day[] }) {
  const [view, setView] = useState<'chart' | 'table'>('chart');
  const wrap = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(720);
  const [hover, setHover] = useState<number | null>(null);

  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(Math.max(280, el.clientWidth)));
    ro.observe(el);
    setW(Math.max(280, el.clientWidth));
    return () => ro.disconnect();
  }, [view]);

  const max = useMemo(() => niceMax(Math.max(1, ...daily.map(total))), [daily]);
  const sums = useMemo(() => Object.fromEntries(SERIES.map((s) => [s.key, daily.reduce((a, d) => a + d[s.key], 0)])) as Record<(typeof SERIES)[number]['key'], number>, [daily]);
  const grand = SERIES.reduce((a, s) => a + sums[s.key], 0);

  const plotW = w - PAD_L - 6;
  const slot = plotW / daily.length;
  const bar = Math.min(MAX_BAR, Math.max(4, slot * 0.62));
  const y = (v: number) => H - (v / max) * H;
  const ticks = [0, 1, 2, 3, 4].map((i) => (max / 4) * i);

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <ul className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px]">
          {SERIES.map((s) => (
            <li key={s.key} className="flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-[3px]" style={{ background: s.color }} />
              <span>{s.label}</span>
              <span className="text-muted tabular">{formatNumber(sums[s.key])}</span>
            </li>
          ))}
        </ul>
        <Segmented value={view} onChange={setView} options={[{ id: 'chart', label: 'Gráfico' }, { id: 'table', label: 'Tabela' }]} />
      </div>

      {grand === 0 ? (
        <p className="py-10 text-center text-sm text-muted">Nenhuma execução nos últimos 30 dias.</p>
      ) : view === 'table' ? (
        <div className="scroll-thin max-h-[260px] overflow-auto rounded-lg border">
          <table className="w-full text-sm">
            <thead className="sticky top-0 bg-surface-2 text-left text-xs text-muted">
              <tr>
                <th className="px-3 py-2 font-medium">Dia</th>
                {SERIES.slice().reverse().map((s) => <th key={s.key} className="px-3 py-2 text-right font-medium">{s.label}</th>)}
                <th className="px-3 py-2 text-right font-medium">Total</th>
              </tr>
            </thead>
            <tbody>
              {daily.slice().reverse().map((d) => (
                <tr key={d.day} className="border-t">
                  <td className="px-3 py-1.5">{dm(d.day)}</td>
                  {SERIES.slice().reverse().map((s) => <td key={s.key} className="px-3 py-1.5 text-right tabular">{d[s.key] || <span className="text-faint">–</span>}</td>)}
                  <td className="px-3 py-1.5 text-right font-medium tabular">{total(d)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div ref={wrap} className="relative" style={{ height: H + AXIS }}>
          <svg width={w} height={H + AXIS} role="img" aria-label={`Execuções por dia nos últimos 30 dias: ${sums.ok} com sucesso, ${sums.partial} parciais, ${sums.failed} com falha`} className="block overflow-visible">
            {ticks.map((t) => (
              <g key={t}>
                <line x1={PAD_L} x2={w - 6} y1={y(t)} y2={y(t)} stroke="var(--border)" strokeWidth={1} />
                <text x={PAD_L - 8} y={y(t) + 4} textAnchor="end" fontSize={11} fill="var(--faint)" className="tabular">{t}</text>
              </g>
            ))}
            {daily.map((d, i) => {
              const cx = PAD_L + slot * i + slot / 2;
              const present = SERIES.filter((s) => d[s.key] > 0);
              let acc = 0;
              return (
                <g key={d.day}>
                  {hover === i && <rect x={PAD_L + slot * i} y={0} width={slot} height={H} fill="var(--surface-2)" opacity={0.7} />}
                  {present.map((s, k) => {
                    const h = Math.max(MIN_SEG, (d[s.key] / max) * H);
                    const top = H - acc - h;
                    acc += h;
                    const isTop = k === present.length - 1;
                    const hh = isTop ? h : h - GAP; // vão de 2px na superfície entre os segmentos
                    const x = cx - bar / 2;
                    const r = Math.min(4, hh / 2);
                    const path = isTop
                      ? `M${x},${top + hh} V${top + r} Q${x},${top} ${x + r},${top} H${x + bar - r} Q${x + bar},${top} ${x + bar},${top + r} V${top + hh} Z`
                      : `M${x},${top + GAP} h${bar} v${hh} h${-bar} Z`;
                    return <path key={s.key} d={path} fill={s.color} />;
                  })}
                  {(i % Math.ceil(daily.length / 6) === 0 || i === daily.length - 1) && (
                    <text x={cx} y={H + 18} textAnchor="middle" fontSize={11} fill="var(--muted)">{dm(d.day)}</text>
                  )}
                  {/* área de toque = coluna inteira (bem maior que a barra), acessível por teclado */}
                  <rect
                    x={PAD_L + slot * i}
                    y={0}
                    width={slot}
                    height={H}
                    fill="transparent"
                    tabIndex={0}
                    role="img"
                    aria-label={`${dm(d.day)}: ${d.ok} sucesso, ${d.partial} parciais, ${d.failed} falhas, ${d.other} outros`}
                    onMouseEnter={() => setHover(i)}
                    onMouseLeave={() => setHover(null)}
                    onFocus={() => setHover(i)}
                    onBlur={() => setHover(null)}
                    style={{ outline: 'none' }}
                  />
                </g>
              );
            })}
          </svg>
          {hover !== null && daily[hover] && <Tip day={daily[hover]} x={PAD_L + slot * hover + slot / 2} w={w} />}
        </div>
      )}
    </div>
  );
}

function Tip({ day, x, w }: { day: Day; x: number; w: number }) {
  const left = x > w - 190;
  return (
    <div className="pointer-events-none absolute top-1 z-10 w-44 rounded-lg border bg-surface px-3 py-2 text-xs shadow-[var(--shadow-lg)]" style={left ? { right: w - x + 14 } : { left: x + 14 }}>
      <p className="mb-1 font-medium">{weekday(day.day)}, {dm(day.day)}</p>
      {SERIES.slice().reverse().map((s) => (
        <p key={s.key} className="flex items-center justify-between gap-2 py-px">
          <span className="flex items-center gap-1.5"><span className="h-2 w-2 rounded-[2px]" style={{ background: s.color }} />{s.label}</span>
          <span className="tabular">{day[s.key]}</span>
        </p>
      ))}
      <p className="mt-1 flex justify-between border-t pt-1 font-medium"><span>Total</span><span className="tabular">{total(day)}</span></p>
    </div>
  );
}
