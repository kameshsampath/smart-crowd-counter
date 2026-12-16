/**
 * A table cell as text, with an average always at two decimals.
 *
 * The decision comes from the column, not the value: an average of exactly 34 must read
 * 34.00 so a column of averages lines up, and a count must stay 34 because padding it
 * would claim precision it does not have. The value alone cannot tell those apart, and
 * the SQL cannot either — a rounded numeric drops its trailing zeros before it arrives.
 *
 * The column's declared type decides, per the Apache Ossie model the answer came from.
 * Falling back to the `average_` name prefix when no type is passed keeps a caller that
 * predates the type information working, but the type is the authority: a metric renamed
 * `mean_attendees` with `datatype: Float` still shows its decimals.
 */
export const showsDecimals = (column: string, datatype?: string | null) =>
    datatype ? datatype === "Float" : column.startsWith("average_")

export function showCell(value: unknown, column: string, datatype?: string | null): string {
    if (value === null || value === undefined) return "—"
    if (typeof value === "number" && showsDecimals(column, datatype)) return value.toFixed(2)
    return String(value)
}
