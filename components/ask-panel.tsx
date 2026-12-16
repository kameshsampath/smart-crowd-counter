"use client"

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react"
import { ClipboardCopy, LoaderCircle, MessageSquare, Sparkles, X } from "lucide-react"
import { SUGGESTIONS } from "@/lib/suggestions"
import { showCell } from "@/lib/cell-format"

/**
 * Ask a question about the analysis history.
 *
 * It opens as a drawer rather than sitting inline under the map: answers can be tall (a
 * day series, a city breakdown) and pushing the dashboard down the page to show one made
 * the page jump on every question.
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
    datatypes?: (string | null)[]
    rows?: unknown[][]
    truncated?: boolean
}

type AskContext = { open: () => void; close: () => void; isOpen: boolean }

const AskState = createContext<AskContext | null>(null)

function useAsk(): AskContext {
    const value = useContext(AskState)
    if (!value) throw new Error("AskPanel parts must sit inside <AskProvider>")
    return value
}

/**
 * Holds the drawer's open state so the button can live in the header while the dialog
 * renders beside it. A modal <dialog> paints in the top layer wherever it is mounted, but
 * nesting it inside <header> puts the whole panel in the header's document structure,
 * which reads badly for assistive tech.
 */
export function AskProvider({ children }: { children: ReactNode }) {
    const [isOpen, setAskOpen] = useState(false)
    return <AskState.Provider value={{ isOpen, open: () => setAskOpen(true), close: () => setAskOpen(false) }}>{children}</AskState.Provider>
}

/** The header trigger. */
export function AskButton() {
    const { open } = useAsk()
    return (
        <button className="ask-open" type="button" onClick={open}>
            <MessageSquare size={17} />
            Ask the history
        </button>
    )
}

/** The drawer. Mount it once, outside <header>. */
export function AskPanel() {
    const { isOpen: open, close } = useAsk()
    const setOpen = (next: boolean) => (next ? undefined : close())
    const [question, setQuestion] = useState("")
    const [answer, setAnswer] = useState<Answer | null>(null)
    const [asking, setAsking] = useState(false)
    const [copied, setCopied] = useState(false)
    const drawer = useRef<HTMLDialogElement>(null)

    useEffect(() => {
        const element = drawer.current
        if (!element) return
        if (open && !element.open) element.showModal()
        if (!open && element.open) element.close()
    }, [open])

    useEffect(() => {
        const element = drawer.current
        if (!element) return
        // Esc closes a modal dialog without telling React, so the state follows it.
        const sync = () => setOpen(element.open)
        element.addEventListener("close", sync)
        return () => element.removeEventListener("close", sync)
    }, [])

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
            <dialog ref={drawer} className="ask-drawer" aria-label="Ask about the analysis history">
                <div className="ask-drawer-head">
                    <h2>Ask the history <span>estimates</span></h2>
                    <button className="icon-button" type="button" aria-label="Close" title="Close" onClick={() => setOpen(false)}>
                        <X size={18} />
                    </button>
                </div>
                <div className="ask-drawer-body">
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

                    {answer ? (
                        <div className="ask-answer" role="status" aria-live="polite">
                            <p className="ask-asked">{answer.question}</p>
                            {answer.ok ? (
                                <>
                                    <table>
                                        <thead>
                                            <tr>{(answer.columns ?? []).map(column => <th key={column}>{column}</th>)}</tr>
                                        </thead>
                                        <tbody>
                                            {(answer.rows ?? []).map((row, index) => (
                                                <tr key={index}>{row.map((cell, position) => <td key={position}>{showCell(cell, answer.columns?.[position] ?? "", answer.datatypes?.[position])}</td>)}</tr>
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
                        </div>
                    ) : (
                        <p className="ask-note">Pick one of the questions above, or type your own. Suggestions come from the semantic model, so they are the questions this data can answer.</p>
                    )}
                </div>
                {/* Just the caveat: how the answer was built is the docs' job, and a claim
                    about SQL sitting under visible SQL invites a reader to doubt both. */}
                <p className="ask-note ask-drawer-foot">Estimates, not attendance records.</p>
            </dialog>
    )
}
