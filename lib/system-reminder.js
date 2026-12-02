/** An opening or closing reminder tag, in any case, with any attributes and spacing. */
const REMINDER_TAG = /<\/?\s*system-reminder\b[^>]*>/gi

/**
 * Render one mid-conversation system message as user-role text.
 *
 * DSH appends system-prompt section changes after the conversation has started
 * when the route does not declare `systemPromptUpdate: 'in-history'`; the
 * adapter then has to carry each later message in its own prompt or reminder
 * format. The `<system-reminder>` frame is what DSH's own pi-ai adapter uses for
 * that fallback, and any reminder tag inside the wrapped text is neutralised so
 * the body cannot end or reopen the frame: a model that reads `&lt;` as a plain
 * character sees `&lt;system-reminder>` as text, while no parser can mistake it
 * for a tag. A backslash escape would still look like a tag to a model that
 * does not honour it, and a zero-width marker is invisible in a transcript.
 *
 * @param {string} text already sanitized instruction text
 * @returns {string}
 */
export function systemReminder(text) {
  const body = String(text).replace(REMINDER_TAG, (match) => match.replace('<', '&lt;'))
  return `<system-reminder>\n${body}\n</system-reminder>`
}
