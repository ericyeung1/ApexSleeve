import type { DailyReturn, MonthlyReturn } from '../../shared/schemas/trading';

export interface DailyCalendarCell {
  key: string;
  day: number | null;
  date: string | null;
  record: DailyReturn | null;
  intensity: 0 | 1 | 2 | 3;
}

export interface DailyCalendarMonth {
  year: number;
  month: number; // 1-12
  cells: DailyCalendarCell[];
  totalNetPnl: number;
  totalTrades: number;
  winDays: number;
  lossDays: number;
  compoundedReturnPct: number;
}

export function computeReturnIntensity(absPct: number, maxAbsPct: number): 1 | 2 | 3 {
  if (maxAbsPct <= 0 || absPct <= 0) return 1;
  const ratio = absPct / maxAbsPct;
  if (ratio >= 0.66) return 3;
  if (ratio >= 0.33) return 2;
  return 1;
}

export function shiftCalendarMonth(
  year: number,
  month: number,
  deltaMonths: number
): { year: number; month: number } {
  const zeroBased = year * 12 + (month - 1) + deltaMonths;
  const nextYear = Math.floor(zeroBased / 12);
  const nextMonth = ((zeroBased % 12) + 12) % 12 + 1;
  return { year: nextYear, month: nextMonth };
}

export function listAvailableMonths(
  dailyReturns: readonly DailyReturn[],
  monthlyReturns: readonly MonthlyReturn[],
  fallbackDate: Date = new Date()
): Array<{ year: number; month: number }> {
  const seen = new Set<string>();
  const months: Array<{ year: number; month: number }> = [];

  const push = (year: number, month: number) => {
    const key = `${year}-${String(month).padStart(2, '0')}`;
    if (seen.has(key)) return;
    seen.add(key);
    months.push({ year, month });
  };

  for (const d of dailyReturns) {
    push(d.year, d.month);
  }
  for (const m of monthlyReturns) {
    push(m.year, m.month);
  }

  if (months.length === 0) {
    push(fallbackDate.getUTCFullYear(), fallbackDate.getUTCMonth() + 1);
  }

  return months.sort((a, b) => (b.year !== a.year ? b.year - a.year : b.month - a.month));
}

export function buildDailyCalendarMonth(
  year: number,
  month: number,
  dailyReturns: readonly DailyReturn[]
): DailyCalendarMonth {
  const monthRecords = dailyReturns.filter((d) => d.year === year && d.month === month);
  const byDay = new Map<number, DailyReturn>();
  let maxAbsPct = 0;
  let totalNetPnl = 0;
  let totalTrades = 0;
  let winDays = 0;
  let lossDays = 0;
  let compoundFactor = 1;

  for (const rec of monthRecords) {
    byDay.set(rec.day, rec);
    maxAbsPct = Math.max(maxAbsPct, Math.abs(rec.returnPct));
    totalNetPnl += rec.netPnl;
    totalTrades += rec.tradeCount;
    if (rec.returnPct > 0) winDays += 1;
    else if (rec.returnPct < 0) lossDays += 1;
    compoundFactor *= 1 + rec.returnPct / 100;
  }

  const firstWeekday = new Date(Date.UTC(year, month - 1, 1)).getUTCDay(); // 0 = Sun ... 6 = Sat
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const totalSlots = Math.ceil((firstWeekday + daysInMonth) / 7) * 7;

  const cells: DailyCalendarCell[] = [];
  for (let slot = 0; slot < totalSlots; slot += 1) {
    const dayNum = slot - firstWeekday + 1;
    if (dayNum < 1 || dayNum > daysInMonth) {
      cells.push({
        key: `pad-${year}-${month}-${slot}`,
        day: null,
        date: null,
        record: null,
        intensity: 0,
      });
      continue;
    }

    const record = byDay.get(dayNum) ?? null;
    const date = `${year}-${String(month).padStart(2, '0')}-${String(dayNum).padStart(2, '0')}`;
    const intensity: 0 | 1 | 2 | 3 =
      record && record.returnPct !== 0
        ? computeReturnIntensity(Math.abs(record.returnPct), maxAbsPct)
        : 0;

    cells.push({
      key: date,
      day: dayNum,
      date,
      record,
      intensity,
    });
  }

  return {
    year,
    month,
    cells,
    totalNetPnl: Number(totalNetPnl.toFixed(2)),
    totalTrades,
    winDays,
    lossDays,
    compoundedReturnPct: Number(((compoundFactor - 1) * 100).toFixed(2)),
  };
}
