package agentchat

import "strings"

// summarySections is the structured checkpoint format the summarizer must
// produce; a later compaction and the continuing turn both rely on the same
// headings being present
const summarySections = `## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]`

// summaryFormatRules are shared by both prompt variants: the summary replaces
// live history, so anything left out is lost for the rest of the session
const summaryFormatRules = `Keep each section concise. Preserve exact file paths, function names, and error messages.
Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`

// summarySystemPrompt pins the summarizer role: it must summarize, not answer
const summarySystemPrompt = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI coding assistant, then produce a structured summary following the exact format specified.

` + summaryFormatRules

// initialSummaryPrompt is used when the thread has never been compacted
func initialSummaryPrompt(conversation string) string {
	var b strings.Builder
	b.WriteString("The conversation below is a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work.\n\n")
	b.WriteString("Use this EXACT format:\n\n")
	b.WriteString(summarySections)
	b.WriteString("\n\n")
	b.WriteString(summaryFormatRules)
	b.WriteString("\n\n<conversation>\n")
	b.WriteString(conversation)
	b.WriteString("\n</conversation>")
	return b.String()
}

// updateSummaryPrompt carries an existing checkpoint forward: the next turn
// must not lose what was already recorded, only merge in what happened since
func updateSummaryPrompt(previousSummary, conversation string) string {
	var b strings.Builder
	b.WriteString("The conversation below is NEW conversation messages to incorporate into the existing summary provided in <previous-summary> tags.\n\n")
	b.WriteString("Update the existing structured summary with new information. RULES:\n")
	b.WriteString("- PRESERVE all existing information from the previous summary\n")
	b.WriteString("- ADD new progress, decisions, and context from the new messages\n")
	b.WriteString("- UPDATE the Progress section: move items from \"In Progress\" to \"Done\" when completed\n")
	b.WriteString("- UPDATE \"Next Steps\" based on what was accomplished\n")
	b.WriteString("- PRESERVE exact file paths, function names, and error messages\n")
	b.WriteString("- If something is no longer relevant, you may remove it\n\n")
	b.WriteString("Use this EXACT format:\n\n")
	b.WriteString(summarySections)
	b.WriteString("\n\n")
	b.WriteString(summaryFormatRules)
	b.WriteString("\n\n<previous-summary>\n")
	b.WriteString(previousSummary)
	b.WriteString("\n</previous-summary>\n\n<conversation>\n")
	b.WriteString(conversation)
	b.WriteString("\n</conversation>")
	return b.String()
}

// turnPrefixPrompt summarizes the opening of a turn that was too large to keep,
// so the retained suffix of that turn still reads in context
func turnPrefixPrompt(conversation string) string {
	var b strings.Builder
	b.WriteString("This is the PREFIX of a turn that was too large to keep. The SUFFIX immediately follows in the conversation.\n\n")
	b.WriteString("Summarize the prefix to provide context for the remaining messages:\n\n")
	b.WriteString("Focus on:\n")
	b.WriteString("- What was being attempted\n")
	b.WriteString("- What has been done so far in this turn\n")
	b.WriteString("- What remains to be done\n")
	b.WriteString("- Any important state that must be preserved\n\n")
	b.WriteString("Use the same structured format:\n\n")
	b.WriteString(summarySections)
	b.WriteString("\n\n")
	b.WriteString(summaryFormatRules)
	b.WriteString("\n\n<conversation>\n")
	b.WriteString(conversation)
	b.WriteString("\n</conversation>")
	return b.String()
}

// mergeSplitSummaries joins the finished history summary with the partial-turn
// summary; the split marker keeps a later update pass aware that the tail turn
// was recorded in two pieces
const splitSummarySeparator = "\n\n---\n\n**Turn Context (split turn):**\n\n"

func mergeSplitSummaries(historySummary, turnSummary string) string {
	historySummary = strings.TrimSpace(historySummary)
	turnSummary = strings.TrimSpace(turnSummary)
	if historySummary == "" {
		return turnSummary
	}
	if turnSummary == "" {
		return historySummary
	}
	return historySummary + splitSummarySeparator + turnSummary
}
