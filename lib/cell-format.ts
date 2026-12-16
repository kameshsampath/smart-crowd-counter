/**
 * A table cell as text, with averages always at two decimals.
 *
 * The decision comes from the column, not the value: an average of exactly 34 must read
 * 34.00 so a column of averages lines up, and a count must stay 34 because padding it
 * would claim precision it does not have. The value alone cannot tell those apart, and
 * the SQL cannot either — a rounded numeric drops its trailing zeros before it arrives.
 * The metrics are named `average_*` in `semantic/crowd.yaml`, which is what this keys on.
 */
export const showsDecimals = (column: string) => column.startsWith("average_")

export function showCell(value: unknown, column: string): string {
    if (value === null || value === undefined) return "—"
    if (typeof value === "number" && showsDecimals(column)) return value.toFixed(2)
    return String(value)
}
