// Hot registers: the paid license ends soon, so the current manager keeps them when possible.

import { describe, expect, it } from "vitest";

import type { ManagersConfigInput } from "../src/core/config.ts";
import {
  COL_INN,
  COL_LICENSE_END,
  COL_MANAGER,
  COL_MANAGER_NAME,
  COL_STATUS,
  COL_TARIFF,
  COL_TERMINATION,
} from "../src/core/constants.ts";
import { distribute, parseHotDays } from "../src/core/distribute.ts";
import type { Cell } from "../src/core/pystr.ts";
import { dayNumber, parseDay, type Table } from "../src/core/table.ts";

const TODAY = new Date(2026, 11, 2); // 02.12.2026, local calendar
const COLUMNS = [COL_MANAGER_NAME, COL_MANAGER, COL_INN, COL_TARIFF, COL_STATUS, COL_TERMINATION, COL_LICENSE_END];

/** `DD.MM.YYYY` text `days` after 02.12.2026, the way the export writes it. */
function inDays(days: number): string {
  const d = new Date(Date.UTC(2026, 11, 2 + days));
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getUTCDate())}.${pad(d.getUTCMonth() + 1)}.${d.getUTCFullYear()}`;
}

let inn = 0;
function row(manager: string, tariff: number, end: Cell, status = "topay"): Cell[] {
  inn += 1;
  return [manager, `${manager}@cp.ru`, String(inn).padStart(12, "0"), tariff, status, null, end];
}

function config(...support: string[]): ManagersConfigInput {
  return {
    version: 2,
    managers: support.map((name) => ({ email: `${name}@cp.ru`, name, is_support: true, has_cap: false, cap: null })),
  };
}

const table = (rows: Cell[][], columns = COLUMNS): Table => ({ columns, rows });
const movedInns = (t: Table, cfg: ManagersConfigInput, hotDays: number) =>
  distribute(t, cfg, { hotDays, today: TODAY }).moves.map((m) => m.inn);

describe("parseDay", () => {
  it("reads the export's text dates, ISO dates, Excel dates and serials", () => {
    const expected = dayNumber(2026, 10, 1);
    expect(parseDay("01.11.2026")).toBe(expected);
    expect(parseDay(" 1.11.2026 ")).toBe(expected);
    expect(parseDay("01.11.2026 00:00:00")).toBe(expected);
    expect(parseDay("2026-11-01")).toBe(expected);
    expect(parseDay(new Date(Date.UTC(2026, 10, 1)))).toBe(expected);
    expect(parseDay(46_327)).toBe(expected); // Excel serial of 2026-11-01
  });

  it("returns null for empty cells and non-dates", () => {
    for (const value of [null, undefined, "", "—", "31.02.2026", "13.13.2026", 12, true]) {
      expect(parseDay(value as Cell), String(value)).toBeNull();
    }
  });
});

describe("hot registers", () => {
  it("an overloaded manager gives away the farthest license ends first", () => {
    // a has 6 registers, b none: 3 leave a. The first rows end the latest.
    const rows = [60, 50, 40, 3, 2, 1].map((d) => row("a", 1, inDays(d)));
    const t = table(rows);
    const cfg = config("a", "b");

    expect(movedInns(t, cfg, 20)).toEqual([rows[0]![2], rows[1]![2], rows[2]![2]]);
    // The rule off: row order decides, the last rows leave.
    expect(movedInns(t, cfg, 0)).toEqual([rows[3]![2], rows[4]![2], rows[5]![2]]);
  });

  it("hot registers on their own manager are swapped for tariffs only beyond the tolerance", () => {
    // a holds 8 monthly, b 8 annual. Perfect mix is 4/4 each: 4 swaps, 8 moves.
    const hotRows = [
      ...Array.from({ length: 8 }, () => row("a", 1, inDays(5))),
      ...Array.from({ length: 8 }, () => row("b", 12, inDays(5))),
    ];
    const cfg = config("a", "b");

    const off = distribute(table(hotRows), cfg, { hotDays: 0, today: TODAY });
    expect(off.moves).toHaveLength(8);

    // Hot: one swap brings the deviation from 4 to 3, which is inside the tolerance.
    const on = distribute(table(hotRows), cfg, { hotDays: 20, today: TODAY });
    expect(on.moves).toHaveLength(2);
    expect(Math.max(...on.summary.map((r) => Math.abs(r.delta_1)))).toBe(3);
    expect(on.checks).toContain("Горячих касс (до конца лицензии меньше 20 дн.): 16, перенесено: 2, из них с support-менеджеров: 2");
  });

  it("registers far from their license end are still swapped to the perfect mix", () => {
    const coldRows = [
      ...Array.from({ length: 8 }, () => row("a", 1, inDays(45))),
      ...Array.from({ length: 8 }, () => row("b", 12, inDays(45))),
    ];
    const result = distribute(table(coldRows), config("a", "b"), { hotDays: 20, today: TODAY });
    expect(result.moves).toHaveLength(8);
    expect(Math.max(...result.summary.map((r) => Math.abs(r.delta_1)))).toBe(0);
  });

  it("an expired license counts as hot", () => {
    const rows = [
      ...Array.from({ length: 8 }, () => row("a", 1, inDays(-31))),
      ...Array.from({ length: 8 }, () => row("b", 12, inDays(-31))),
    ];
    expect(distribute(table(rows), config("a", "b"), { hotDays: 20, today: TODAY }).moves).toHaveLength(2);
  });

  it("registers of a non-support manager move whatever their license end", () => {
    const rows = [...Array.from({ length: 4 }, () => row("sales", 1, inDays(1))), row("a", 1, inDays(1))];
    const result = distribute(table(rows), config("a", "b"), { hotDays: 20, today: TODAY });
    expect(result.newManagerEmails.filter((m) => m === "sales@cp.ru")).toHaveLength(0);
    expect(result.summary.map((r) => r.fact_total).sort()).toEqual([2, 3]);
  });

  it("without the column, or with it empty, the result is the same as with the rule off", () => {
    const rows = [
      ...Array.from({ length: 8 }, () => row("a", 1, null)),
      ...Array.from({ length: 8 }, () => row("b", 12, null)),
    ];
    const cfg = config("a", "b");
    const empty = distribute(table(rows), cfg, { hotDays: 20, today: TODAY });
    expect(empty.moves).toHaveLength(8);
    expect(empty.checks).toContain(
      `В колонке «${COL_LICENSE_END}» нет ни одной даты: правило горячих касс не применялось`,
    );

    const noColumn = table(rows.map((r) => r.slice(0, -1)), COLUMNS.slice(0, -1));
    const plain = distribute(noColumn, cfg, { hotDays: 20, today: TODAY });
    expect(plain.newManagerEmails).toEqual(empty.newManagerEmails);
    expect(plain.checks.some((line) => line.includes("горяч"))).toBe(false);
  });

  it("paid registers stay put as before", () => {
    const rows = [
      ...Array.from({ length: 6 }, () => row("a", 1, inDays(60), "paid")),
      row("b", 1, inDays(60)),
    ];
    const result = distribute(table(rows), config("a", "b"), { hotDays: 20, today: TODAY });
    expect(result.newManagerEmails.slice(0, 6).every((m) => m === "a@cp.ru")).toBe(true);
  });
});

describe("parseHotDays", () => {
  it("falls back to 20 and clamps to whole days in 0..365", () => {
    expect(parseHotDays(null)).toBe(20);
    expect(parseHotDays("")).toBe(20);
    expect(parseHotDays("abc")).toBe(20);
    expect(parseHotDays("0")).toBe(0);
    expect(parseHotDays("14.7")).toBe(14);
    expect(parseHotDays("-3")).toBe(0);
    expect(parseHotDays("1000")).toBe(365);
  });
});
