"use client"

import { useState } from "react"
import { ClipboardCopy, LoaderCircle, MessageSquare, Sparkles } from "lucide-react"

/**
 * Ask a question about the analysis history.
 *
 * The panel shows the SQL beside the rows on purpose: an answer a person cannot audit is
 * a claim, and this data is full of estimates. When the model cannot map the question onto
 * the semantic model, it says what is missing instead of guessing.
 */

type Answer = {
    ok: boolean
    question: string
    reason?: string
    sql?: string
    columns?: string[]
    rows?: unknown[][]
    truncated?: boolean
}

const SUGGESTIONS = [
    "How many photos per city?",
    "Average attendees per day of capture",
    "Which prompt version has the worst hands-up rate?",
    "Average latency by model",
]

const show = (value: unknown) => value === null || value === undefined ? "—" : String(value)

export function AskPanel() {
    const [question, setQuestion] = useState("")
    const [answer, setAnswer] = useState<Answer | null>(null)
    const [asking, setAsking] = useState(false)
    const [copied, setCopied] = useState(false)

    async function ask(text: string) {
        const trimmed = text.trim()
        if (trimmed.length < 3 || asking) return
        setAsking(true)
        setCopied(false)
        try {
            const response = await fetch("/api/ask", {
                method: "POST",
                headers: { "Content-Type": "application/json", "x-crowd-action": "1" },
                body: JSON.stringify({ question: trimmed }),
            })
            const body = await response.json()
            setAnswer({ ...body, question: trimmed })
        } catch (error) {
            setAnswer({ ok: false, question: trimmed, reason: error instanceof Error ? error.message : "The question could not be sent." })
        } finally {
            setAsking(false)
        }
    }

    async function copy() {
        if (!answer?.sql) return
        try {
            await navigator.clipboard.writeText(answer.sql)
            setCopied(true)
        } catch (_error) {
            setCopied(false)
        }
    }

    return (
        <section className="ask-panel" aria-label="Ask about the analysis history">
            <div className="section-heading">
                <h2>Ask the history <span>estimates</span></h2>
                <MessageSquare size={18} />
            </div>
            <form
                className="ask-form"
                onSubmit={event => {
                    event.preventDefault()
                    void ask(question)
                }}
            >
                <input
                    value={question}
                    onChange={event => setQuestion(event.target.value)}
                    placeholder="Which city has the busiest sessions?"
                    aria-label="Question about the analysis history"
                    maxLength={500}
                    disabled={asking}
                />
                <button className="primary-button" type="submit" disabled={asking || question.trim().length < 3}>
                    {asking ? <LoaderCircle size={17} className="spin" /> : <Sparkles size={17} />} Ask
                </button>
            </form>
            <div className="ask-suggestions">
                {SUGGESTIONS.map(suggestion => (
                    <button
                        key={suggestion}
                        className="ask-chip"
                        type="button"
                        disabled={asking}
                        onClick={() => {
                            setQuestion(suggestion)
                            void ask(suggestion)
                        }}
                    >
                        {suggestion}
                    </button>
                ))}
            </div>

            {answer && (
                <div className="ask-answer" role="status" aria-live="polite">
                    {answer.ok ? (
                        <>
                            <table>
                                <thead>
                                    <tr>{(answer.columns ?? []).map(column => <th key={column}>{column}</th>)}</tr>
                                </thead>
                                <tbody>
                                    {(answer.rows ?? []).map((row, index) => (
                                        <tr key={index}>{row.map((cell, position) => <td key={position}>{show(cell)}</td>)}</tr>
                                    ))}
                                </tbody>
                            </table>
                            {!(answer.rows ?? []).length && <p className="ask-empty">No rows match that question.</p>}
                            {answer.truncated && <p className="ask-note">Showing the first rows only; the query is row-limited.</p>}
                        </>
                    ) : (
                        <p className="ask-refusal">{answer.reason}</p>
                    )}
                    {answer.sql && (
                        <details className="ask-sql" open={!answer.ok}>
                            <summary>
                                <span>SQL this answer came from</span>
                                <button className="icon-button" type="button" aria-label="Copy the SQL" title="Copy the SQL" onClick={() => void copy()}>
                                    <ClipboardCopy size={16} />
                                </button>
                                {copied && <span className="ask-copied">Copied</span>}
                            </summary>
                            <pre>{answer.sql}</pre>
                        </details>
                    )}
                    <p className="ask-note">Estimates, not attendance records. The model picks metric and dimension names from a fixed list; it never writes SQL.</p>
                </div>
            )}
        </section>
    )
}
