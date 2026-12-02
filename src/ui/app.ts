// The application window: toolbar, tabs, and the actions behind the buttons.

import {
  type ManagerEntry,
  type ManagersConfig,
  defaultConfig,
  ensureManagersPresent,
  getSupportManagers,
  getSupportWithoutEmail,
  parseManagersConfig,
  serializeManagersConfig,
} from "../core/config.ts";
import { COL_MANAGER } from "../core/constants.ts";
import {
  type DistributionResult,
  type MoveRow,
  type SummaryRow,
  distribute,
  parseHotDays,
} from "../core/distribute.ts";
import { type Table, managersFromTable } from "../core/table.ts";
import { buildResultWorkbook, buildTransferWorkbook, parseTransferDate, readInputTable } from "../core/xlsx.ts";
import type { Platform } from "../platform/types.ts";
import { renderChart } from "./chart.ts";
import { type Column, dataTable } from "./datatable.ts";
import { confirmDialog, pickDateDialog, showMessage, todayIso } from "./dialogs.ts";
import { clear, h } from "./dom.ts";
import { createManagersTab } from "./managers-tab.ts";
import { createUpdateController } from "./update-controller.ts";
import { createUpdateView } from "./update-view.ts";

// The first background check waits for the window to settle; then once every few hours,
// for a window that stays open all week.
const FIRST_UPDATE_CHECK_MS = 5_000;
const UPDATE_CHECK_EVERY_MS = 6 * 60 * 60 * 1000;

type TabId = "summary" | "moves" | "checks" | "chart" | "managers";

const TABS: readonly { id: TabId; label: string }[] = [
  { id: "summary", label: "Summary" },
  { id: "moves", label: "Moves" },
  { id: "checks", label: "Checks" },
  { id: "chart", label: "Chart" },
  { id: "managers", label: "Менеджеры" },
];

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

function deltaClass(value: number): string {
  return value === 0 ? "muted" : "delta";
}

const summaryColumns: Column<SummaryRow>[] = [
  { label: "Менеджер", value: (r) => r.name },
  { label: "Почта", value: (r) => r.manager, cellClass: () => "muted" },
  { label: "Cap", align: "right", value: (r) => (r.has_cap ? r.cap_value : "—"), cellClass: (r) => (r.has_cap ? undefined : "muted") },
  { label: "Оплачено", align: "right", value: (r) => r.locked_paid },
  { label: "Цель", group: "Всего", align: "right", value: (r) => r.target_total },
  { label: "Факт", group: "Всего", align: "right", value: (r) => r.fact_total, cellClass: () => "strong" },
  { label: "Δ", group: "Всего", align: "right", value: (r) => r.delta_total, cellClass: (r) => deltaClass(r.delta_total) },
  { label: "Цель", group: "1 мес", align: "right", value: (r) => r.target_1 },
  { label: "Факт", group: "1 мес", align: "right", value: (r) => r.fact_1 },
  { label: "Δ", group: "1 мес", align: "right", value: (r) => r.delta_1, cellClass: (r) => deltaClass(r.delta_1) },
  { label: "Цель", group: "3 мес", align: "right", value: (r) => r.target_3 },
  { label: "Факт", group: "3 мес", align: "right", value: (r) => r.fact_3 },
  { label: "Δ", group: "3 мес", align: "right", value: (r) => r.delta_3, cellClass: (r) => deltaClass(r.delta_3) },
  { label: "Цель", group: "12 мес", align: "right", value: (r) => r.target_12 },
  { label: "Факт", group: "12 мес", align: "right", value: (r) => r.fact_12 },
  { label: "Δ", group: "12 мес", align: "right", value: (r) => r.delta_12, cellClass: (r) => deltaClass(r.delta_12) },
];

const movesColumns: Column<MoveRow>[] = [
  { label: "ИНН", value: (r) => (r.inn === null ? "" : String(r.inn)), cellClass: () => "mono" },
  { label: "Был", value: (r) => r.old_manager },
  { label: "Стал", value: (r) => r.new_manager },
  { label: "Тариф", align: "right", value: (r) => r.tariff },
  { label: "Оплачена", align: "center", value: (r) => (r.paid === 1 ? "Да" : "—"), cellClass: (r) => (r.paid === 1 ? "yes" : "muted") },
];

function checkLineClass(line: string): string {
  if (line.startsWith("ПРЕВЫШЕН") || line.includes(": НЕТ")) return "check-bad";
  if (line.includes(": ДА")) return "check-good";
  if (line.startsWith("  ")) return "check-detail";
  return "";
}

function stat(label: string, value: number): HTMLElement {
  return h("div", { class: "stat" }, h("span", { class: "stat-value" }, value.toLocaleString("ru-RU")), h("span", { class: "stat-label" }, label));
}

function emptyState(text: string): HTMLElement {
  return h("div", { class: "empty" }, h("p", {}, text));
}

function resultName(sourceName: string): string {
  return `${sourceName.replace(/\.xlsx$/i, "")}-result.xlsx`;
}

/** Russian noun form for a count: 1 касса, 2 кассы, 5 касс. */
export function pluralRu(n: number, one: string, few: string, many: string): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}

function transferName(sourceName: string, date: string): string {
  return `${sourceName.replace(/\.xlsx$/i, "")}-переносы-${date}.xlsx`;
}

const HOT_DAYS_KEY = "kassa-distributor.hot-days";

export interface AppHandle {
  /** Loads an already parsed export, as if it had been picked from disk. */
  loadTable(table: Table, name: string): Promise<void>;
  /** Loads the bytes of an .xlsx export, as if it had been picked from disk. */
  loadExcelFile(name: string, data: ArrayBuffer): Promise<void>;
  run(): void;
  /** The result workbook that "Сохранить результат" would write. */
  exportResult(): Promise<Uint8Array>;
  /** The transfer file that "Сохранить переносы" would write for a `YYYY-MM-DD` date. */
  exportTransfers(date: string): Promise<Uint8Array>;
}

export async function createApp(root: HTMLElement, platform: Platform): Promise<AppHandle> {
  let config: ManagersConfig = defaultConfig();
  let table: Table | null = null;
  let fileName: string | null = null;
  let last: { result: DistributionResult; sourceName: string } | null = null;
  // Whether `last` has been written to disk: a restart for an update would lose it otherwise.
  let resultSaved = true;

  const fileLabel = h("span", { class: "file-label" }, "Файл не загружен");
  const statusLabel = h("span", { class: "status", role: "status", "aria-live": "polite" }, "Готово");
  const setStatus = (text: string) => {
    statusLabel.textContent = text;
  };

  // Hot-register threshold: a per-machine preference, remembered between launches.
  let storedHotDays: string | null = null;
  try {
    storedHotDays = localStorage.getItem(HOT_DAYS_KEY);
  } catch {
    storedHotDays = null;
  }
  const hotDaysInput = h("input", {
    type: "number",
    id: "hot-days",
    min: "0",
    max: "365",
    step: "1",
    inputmode: "numeric",
    value: String(parseHotDays(storedHotDays)),
  });
  const readHotDays = () => parseHotDays(hotDaysInput.value);

  // ---- config -------------------------------------------------------------------------------

  async function persistConfig(): Promise<void> {
    try {
      await platform.writeConfig(serializeManagersConfig(config));
    } catch (error) {
      await showMessage("error", "Ошибка", `Не удалось сохранить managers.json:\n${errorText(error)}`);
    }
  }

  const managersTab = createManagersTab({
    config: () => config,
    update(managers: ManagerEntry[], status: string) {
      config = { version: 2, managers };
      setStatus(status);
      managersTab.refresh();
      void persistConfig();
    },
    hasExcel: () => table !== null,
    mergeFromExcel,
    importConfig: () => void importConfig(),
    reloadConfig: () => void reloadConfig(),
    warn: (text) => void showMessage("warning", "Внимание", text),
    confirmDelete(names) {
      const text =
        names.length === 1 ? `Удалить менеджера '${names[0]}'?` : `Удалить ${names.length} менеджеров?\n${names.map((n) => `• ${n}`).join("\n")}`;
      return confirmDialog("Подтверждение", text, "Удалить");
    },
    configLocation: () => platform.describeConfigLocation(),
  });

  function withExportManagers(next: ManagersConfig): ManagersConfig {
    return table !== null && table.columns.includes(COL_MANAGER) ? ensureManagersPresent(next, managersFromTable(table)) : next;
  }

  function mergeFromExcel(): void {
    if (table === null) {
      void showMessage("warning", "Внимание", "Сначала загрузи Excel.");
      return;
    }
    if (!table.columns.includes(COL_MANAGER)) {
      void showMessage("error", "Ошибка", `В Excel нет колонки '${COL_MANAGER}'.`);
      return;
    }
    config = ensureManagersPresent(config, managersFromTable(table));
    managersTab.refresh();
    guideToManagers("Менеджеры подтянуты из Excel");
    void persistConfig();
  }

  /**
   * Once the export's managers are in, the next step is theirs: pulled-in managers are not support by default,
   * and the Summary tab stays empty until the distribution runs. Show the list instead of an empty tab.
   */
  function guideToManagers(status: string): void {
    selectTab("managers");
    setStatus(getSupportManagers(config).length === 0 ? `${status}. Отметь support-менеджеров и запусти распределение` : status);
  }

  async function reloadConfig(): Promise<void> {
    try {
      const text = await platform.readConfig();
      config = withExportManagers(text === null ? defaultConfig() : parseManagersConfig(text));
      managersTab.refresh();
      setStatus("managers.json перезагружен");
    } catch (error) {
      await showMessage("error", "Ошибка", `Не удалось перезагрузить managers.json:\n${errorText(error)}`);
    }
  }

  async function importConfig(): Promise<void> {
    let picked;
    try {
      picked = await platform.pickConfigFile();
    } catch (error) {
      await showMessage("error", "Ошибка", `Не удалось открыть файл:\n${errorText(error)}`);
      return;
    }
    if (picked === null) return;

    let imported: ManagersConfig;
    try {
      imported = parseManagersConfig(picked.text);
    } catch (error) {
      await showMessage("error", "Ошибка", `Не удалось прочитать ${picked.name}:\n${errorText(error)}`);
      return;
    }
    if (imported.managers.length === 0) {
      await showMessage("warning", "Внимание", `В ${picked.name} нет ни одного менеджера.`);
      return;
    }
    if (config.managers.length > 0) {
      const ok = await confirmDialog(
        "Импорт managers.json",
        `Заменить текущий список (${config.managers.length}) менеджерами из ${picked.name} (${imported.managers.length})?`,
        "Заменить",
      );
      if (!ok) return;
    }
    config = withExportManagers(imported);
    managersTab.refresh();
    setStatus(`Импортировано менеджеров: ${imported.managers.length}`);
    await persistConfig();
  }

  // ---- Excel and distribution --------------------------------------------------------------

  async function loadTable(next: Table, name: string): Promise<void> {
    table = next;
    fileName = name;
    fileLabel.textContent = name;
    setStatus("Excel загружен");
    if (next.columns.includes(COL_MANAGER)) {
      config = ensureManagersPresent(config, managersFromTable(next));
      managersTab.refresh();
      guideToManagers("Excel загружен");
      await persistConfig();
    }
  }

  async function loadExcelFile(name: string, data: ArrayBuffer): Promise<void> {
    try {
      await loadTable(await readInputTable(data), name);
    } catch (error) {
      await showMessage("error", "Ошибка", `Не удалось прочитать Excel:\n${errorText(error)}`);
    }
  }

  async function loadExcel(): Promise<void> {
    try {
      const picked = await platform.pickExcel();
      if (picked !== null) await loadExcelFile(picked.name, picked.data);
    } catch (error) {
      await showMessage("error", "Ошибка", `Не удалось прочитать Excel:\n${errorText(error)}`);
    }
  }

  async function exportResult(): Promise<Uint8Array> {
    if (last === null) throw new Error("Сначала запусти распределение.");
    return new Uint8Array(await (await buildResultWorkbook(last.result)).arrayBuffer());
  }

  async function exportTransfers(date: string): Promise<Uint8Array> {
    if (last === null) throw new Error("Сначала запусти распределение.");
    return new Uint8Array(await (await buildTransferWorkbook(last.result.moves, parseTransferDate(date))).arrayBuffer());
  }

  function run(): void {
    if (table === null) {
      void showMessage("warning", "Внимание", "Сначала загрузи Excel.");
      return;
    }
    if (getSupportManagers(config).length === 0) {
      const withoutEmail = getSupportWithoutEmail(config);
      const note = withoutEmail.length > 0 ? `\n\nSupport без почты в раскладке не участвуют: ${withoutEmail.join(", ")}. Впиши им почту из выгрузки.` : "";
      selectTab("managers");
      void showMessage(
        "warning",
        "Внимание",
        `Не отмечено ни одного support-менеджера с почтой.\nВыбери в списке тех, кто принимает кассы, поставь галочку «Участвует в сопровождении» и нажми «Добавить / обновить». Потом запусти распределение снова.${note}`,
      );
      return;
    }
    try {
      const result = distribute(table, config, { hotDays: readHotDays() });
      last = { result, sourceName: fileName ?? "result.xlsx" };
      resultSaved = false;
      renderResult(result);
      setStatus("Распределение завершено");
      selectTab("summary");
    } catch (error) {
      void showMessage("error", "Ошибка", `Не удалось выполнить распределение:\n${errorText(error)}`);
    }
  }

  async function saveResult(): Promise<void> {
    if (last === null) {
      await showMessage("warning", "Внимание", "Сначала запусти распределение.");
      return;
    }
    try {
      const path = await platform.saveExcel(resultName(last.sourceName), await exportResult());
      if (path === null) return;
      resultSaved = true;
      setStatus("Результат сохранён");
      await showMessage("info", "Готово", `Результат сохранён:\n${path}`);
    } catch (error) {
      await showMessage("error", "Ошибка", `Не удалось сохранить результат:\n${errorText(error)}`);
    }
  }

  async function saveTransfers(): Promise<void> {
    if (last === null) {
      await showMessage("warning", "Внимание", "Сначала запусти распределение.");
      return;
    }
    const count = last.result.moves.length;
    if (count === 0) {
      await showMessage("info", "Переносов нет", "Все кассы уже стоят где нужно, файл переносов пустой.");
      return;
    }
    const date = await pickDateDialog(
      "Сохранить переносы",
      `В файле ${count.toLocaleString("ru-RU")} ${pluralRu(count, "касса", "кассы", "касс")}: ИНН, почта нового менеджера и дата переноса.`,
      todayIso(),
      "Сохранить",
    );
    if (date === null) return;
    try {
      const path = await platform.saveExcel(transferName(last.sourceName, date), await exportTransfers(date));
      if (path === null) return;
      setStatus("Переносы сохранены");
      await showMessage("info", "Готово", `Файл переносов сохранён:\n${path}`);
    } catch (error) {
      await showMessage("error", "Ошибка", `Не удалось сохранить переносы:\n${errorText(error)}`);
    }
  }

  // ---- layout -------------------------------------------------------------------------------

  const panels = new Map<TabId, HTMLElement>(TABS.map(({ id }) => [id, h("section", { class: "panel", id: `panel-${id}`, role: "tabpanel", "aria-labelledby": `tab-${id}` })]));
  const tabButtons = new Map<TabId, HTMLButtonElement>();

  function selectTab(id: TabId): void {
    for (const [tabId, button] of tabButtons) {
      const active = tabId === id;
      button.setAttribute("aria-selected", String(active));
      button.tabIndex = active ? 0 : -1;
      panels.get(tabId)!.hidden = !active;
    }
  }

  const tabBar = h(
    "div",
    {
      class: "tabs",
      role: "tablist",
      onkeydown: (event: KeyboardEvent) => {
        if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
        const ids = TABS.map((t) => t.id);
        const current = ids.findIndex((id) => tabButtons.get(id)!.getAttribute("aria-selected") === "true");
        const next = ids[(current + (event.key === "ArrowRight" ? 1 : ids.length - 1)) % ids.length]!;
        selectTab(next);
        tabButtons.get(next)!.focus();
      },
    },
    ...TABS.map(({ id, label }) => {
      const button = h("button", { class: "tab", id: `tab-${id}`, role: "tab", "aria-controls": `panel-${id}`, onclick: () => selectTab(id) }, label);
      tabButtons.set(id, button);
      return button;
    }),
  );

  hotDaysInput.addEventListener("change", () => {
    const days = readHotDays();
    hotDaysInput.value = String(days);
    try {
      localStorage.setItem(HOT_DAYS_KEY, String(days));
    } catch {
      // Storage may be unavailable; the field still works for this session.
    }
  });

  const toolbar = h(
    "header",
    { class: "toolbar" },
    h(
      "div",
      { class: "toolbar-actions" },
      h("button", { class: "btn", onclick: () => void loadExcel() }, "Загрузить Excel"),
      h("button", { class: "btn", onclick: mergeFromExcel }, "Подтянуть менеджеров из Excel"),
      h(
        "label",
        {
          class: "inline-field",
          for: hotDaysInput.id,
          title:
            "Касса, у которой до конца оплаченной лицензии меньше стольких дней, по возможности остаётся на своём менеджере. 0 — правило выключено.",
        },
        h("span", {}, "Не трогать, если до конца лицензии <"),
        hotDaysInput,
        h("span", {}, "дн."),
      ),
      h("button", { class: "btn btn-primary", onclick: run }, "Запустить распределение"),
      h("button", { class: "btn", onclick: () => void saveResult() }, "Сохранить результат"),
      h("button", { class: "btn", onclick: () => void saveTransfers() }, "Сохранить переносы"),
    ),
    h("div", { class: "toolbar-info" }, fileLabel, statusLabel),
  );

  function setPanel(id: TabId, ...content: Node[]): void {
    const panel = panels.get(id)!;
    clear(panel);
    panel.append(...content);
  }

  function renderResult(result: DistributionResult): void {
    const inLayout = result.summary.reduce((sum, r) => sum + r.fact_total, 0);
    const total = result.newManagerEmails.length;

    setPanel(
      "summary",
      h("div", { class: "stats" }, stat("строк в выгрузке", total), stat("в раскладке", inLayout), stat("не участвуют", total - inLayout), stat("перемещений", result.moves.length)),
      dataTable(summaryColumns, result.summary).el,
    );
    setPanel(
      "moves",
      result.moves.length === 0 ? emptyState("Перемещений нет: все кассы уже стоят где нужно.") : dataTable(movesColumns, result.moves).el,
    );
    setPanel(
      "checks",
      h(
        "div",
        { class: "checks" },
        ...result.checks.map((line) => h("div", { class: `check-line ${checkLineClass(line)}` }, line === "" ? " " : line)),
      ),
    );
    setPanel("chart", renderChart(result.chart));
  }

  setPanel("summary", emptyState("Загрузи Excel, проверь менеджеров и нажми «Запустить распределение»."));
  setPanel("moves", emptyState("Здесь появится лог перемещений."));
  setPanel("checks", emptyState("Здесь появятся проверки результата."));
  setPanel("chart", emptyState("Здесь появится график «факт против таргета»."));
  setPanel("managers", managersTab.el);

  // The tab list holds only tabs; the update notice sits beside it, on the same strip.
  const tabRow = h("div", { class: "tab-row" }, tabBar);

  if (platform.updates !== null) {
    const updates = platform.updates;
    let view: ReturnType<typeof createUpdateView> | null = null;
    const controller = createUpdateController(updates, (state) => view?.render(state));
    view = createUpdateView(controller, { hasUnsavedResult: () => last !== null && !resultSaved });
    view.render(controller.state());
    tabRow.append(view.chip);
    setTimeout(() => void controller.check({ silent: true }), FIRST_UPDATE_CHECK_MS);
    setInterval(() => void controller.check({ silent: true }), UPDATE_CHECK_EVERY_MS);
  }

  root.append(toolbar, tabRow, h("main", { class: "panels" }, ...TABS.map(({ id }) => panels.get(id)!)));
  selectTab("summary");

  // ---- start --------------------------------------------------------------------------------

  try {
    const text = await platform.readConfig();
    if (text === null) {
      config = defaultConfig();
      await persistConfig();
    } else {
      config = parseManagersConfig(text);
    }
  } catch (error) {
    await showMessage(
      "error",
      "Ошибка",
      `Не удалось прочитать конфиг менеджеров, начинаю с пустого:\n${errorText(error)}\n\nПервое же изменение перезапишет файл. Старый managers.json можно подтянуть кнопкой «Импортировать managers.json…».`,
    );
  }
  managersTab.refresh();

  return { loadTable, loadExcelFile, run, exportResult, exportTransfers };
}
