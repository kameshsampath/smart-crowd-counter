import { readFileSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"

import { SUGGESTIONS } from "@/lib/suggestions"

/**
 * The panel offers starting questions, and the semantic layer that has to answer them
 * lives in `agent/` now. So the resolution check moved with it: `agent/tests/
 * test_suggestions.py` resolves each suggestion against `semantic/crowd.yaml`, and a
 * suggestion the model refuses fails there.
 *
 * What stays here is the half that is this app's own responsibility: the two lists are
 * the same list. A question added to the panel and not to the agent's suite would be
 * offered without ever being checked, which is the failure this test exists to catch.
 */

const PLAN_FILE = path.join(process.cwd(), "agent", "tests", "test_suggestions.py")

describe("the starting questions the panel offers", () => {
    it("are exactly the ones the agent's suite resolves", () => {
        const plan = readFileSync(PLAN_FILE, "utf8")
        const missing = SUGGESTIONS.filter(question => !plan.includes(`"${question}"`))
        expect(missing).toEqual([])
    })

    it("are non-empty and distinct, whether phrased as a question or an instruction", () => {
        // Four of the eight are instructions ("Average latency by model") rather than
        // questions, which is a normal shape for a suggestion chip, so the check is on
        // substance and uniqueness rather than punctuation.
        for (const question of SUGGESTIONS) {
            expect(question.trim().length).toBeGreaterThan(2)
        }
        expect(new Set(SUGGESTIONS).size).toBe(SUGGESTIONS.length)
    })
})
