// Pieces and cartons: quantities are kept in the item's base unit and entered in any unit of the item.
import { fromUnits, isDecimal, toUnits } from '../../lib/decimal.ts';

/** `inBase` = base units in one unit (1 CTN = 24 PCS); the base unit comes first; `ordered` = the unit of the order line. */
export interface ItemUnit { id: string; code: string; inBase?: string; ordered?: boolean }

const trim = (s: string) => s.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');

/** Entered quantity in the base unit, for the hint next to the input. The server converts again and refuses inexact amounts. */
export function inBaseUnit(quantity: string, uomId: string | undefined, units: ItemUnit[] | null | undefined): string | null {
  const u = units?.find((x) => x.id === uomId); const base = units?.[0];
  if (!u?.inBase || !base || u.id === base.id || !isDecimal(quantity)) return null;
  return `${trim(fromUnits((toUnits(quantity, 6) * toUnits(u.inBase, 6)) / 1000000n, 6))} ${base.code}`;
}

/** "250" at 24 a carton -> "10 CTN + 10 PCS"; null when the item has no larger unit or the quantity is below one of it. */
export function packed(quantity: string | null | undefined, units: ItemUnit[] | null | undefined): string | null {
  const base = units?.[0];
  if (!quantity || !base || quantity.startsWith('-')) return null;
  const larger = units!.filter((u) => toUnits(u.inBase ?? '0', 6) > 1000000n);
  const alt = larger.find((u) => u.ordered) ?? larger[0];
  if (!alt) return null;
  const q = toUnits(quantity, 6); const size = toUnits(alt.inBase!, 6);
  const whole = q / size; const rest = q % size;
  if (whole === 0n) return null;
  return `${whole} ${alt.code}${rest ? ` + ${trim(fromUnits(rest, 6))} ${base.code}` : ''}`;
}

/** A quantity in the base unit with its cartons below: "240 PCS / 10 CTN". */
export function Quantity({ value, units }: { value: string | null | undefined; units: ItemUnit[] | null | undefined }) {
  if (value === null || value === undefined) return <>—</>;
  const p = packed(value, units);
  return <><span className="nowrap">{trim(value)}{units?.[0] && ` ${units[0].code}`}</span>{p && <span className="muted small nowrap block">{p}</span>}</>;
}

export function UnitSelect({ label, units, value, onChange }: { label: string; units: ItemUnit[] | null | undefined; value: string; onChange: (id: string) => void }) {
  return (
    <select aria-label={label} value={value} disabled={!units || units.length < 2} onChange={(e) => onChange(e.target.value)}>
      {(units ?? []).map((u) => <option key={u.id} value={u.id}>{u.code}</option>)}
    </select>
  );
}
export const defaultUnit = (units: ItemUnit[] | null | undefined) => (units?.find((u) => u.ordered) ?? units?.[0])?.id ?? '';
