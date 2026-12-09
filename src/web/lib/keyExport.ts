// Turning exported API keys into text the owner can save outside the dashboard.
import type { ExportedKey } from "./api";

export type ExportedConnectionKey = { id: string; name: string | null; provider: string; key: string };

type Row = { name: string; extra: string; key: string };

const usable = <T extends { key: string }>(items: T[]) => items.filter((item) => item.key);

const label = (name: string | null, fallback = "Unnamed key") => (name && name.trim() ? name.trim() : fallback);

const csvCell = (value: string) => (/[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);

function render(rows: Row[], format: "txt" | "csv", header: string[]): string {
  if (format === "csv") {
    const cells = (row: Row) => (row.extra ? [row.name, row.extra, row.key] : [row.name, row.key]);
    return [header.map(csvCell).join(","), ...rows.map((row) => cells(row).map(csvCell).join(","))].join("\n");
  }
  return rows
    .map((row) => (row.extra ? `${row.name}\t${row.extra}\t${row.key}` : `${row.name}\t${row.key}`))
    .join("\n");
}

const keyRows = (items: ExportedKey[]): Row[] =>
  usable(items).map((item) => ({ name: label(item.name), extra: "", key: item.key }));

const connectionRows = (items: ExportedConnectionKey[]): Row[] =>
  usable(items).map((item) => ({ name: label(item.name, item.provider), extra: item.provider, key: item.key }));

/** One tab-separated line per key, so a paste into a spreadsheet stays aligned. */
export function keysToText(items: ExportedKey[]): string {
  return render(keyRows(items), "txt", []);
}

export function keysToCsv(items: ExportedKey[]): string {
  return render(keyRows(items), "csv", ["name", "key"]);
}

export function connectionKeysToText(items: ExportedConnectionKey[]): string {
  return render(connectionRows(items), "txt", []);
}

export function connectionKeysToCsv(items: ExportedConnectionKey[]): string {
  return render(connectionRows(items), "csv", ["name", "provider", "key"]);
}
