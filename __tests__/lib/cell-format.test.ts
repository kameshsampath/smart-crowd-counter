import { describe, expect, it } from "vitest"

import { showCell } from "@/lib/cell-format"

describe("an answer cell", () => {
    it("gives an average two decimals, including when it lands whole", () => {
        // 34.00 and 16.50 rather than 34 and 16.5, so a column of averages lines up.
        expect(showCell(34, "average_attendees")).toBe("34.00")
        expect(showCell(16.5, "average_attendees")).toBe("16.50")
        expect(showCell(42.666666, "average_percentage")).toBe("42.67")
    })

    it("leaves a count alone, because padding it would claim precision it lacks", () => {
        expect(showCell(34, "photos")).toBe("34")
        expect(showCell(1240, "total_attendees")).toBe("1240")
    })

    it("renders a missing value as a dash rather than the text null", () => {
        expect(showCell(null, "average_attendees")).toBe("—")
        expect(showCell(undefined, "photos")).toBe("—")
    })

    it("passes a dimension through as it stands", () => {
        expect(showCell("Bengaluru", "city")).toBe("Bengaluru")
        expect(showCell("2026-01-09", "captured_at_day")).toBe("2026-01-09")
    })
})
