package ir

import "encoding/json"

// Kind is the content kind of one Part cell. Nine cells mirror magpie's
// ir.go; CodeExec is this gateway's reserved cell (Responses
// code_interpreter / Messages code_execution_* normalized cell — mapping
// this step, execution later).
type Kind string

const (
	Text       Kind = "text"
	Image      Kind = "image"
	File       Kind = "file"
	ToolCall   Kind = "tool_call"
	ToolResult Kind = "tool_result"
	Thinking   Kind = "thinking"
	WebSearch  Kind = "web_search"     // platform-closed-loop search: Text=query, Hits=results
	Advice     Kind = "advisor"        // Messages advisor pseudo-tool (another model call, not tool execution)
	CodeExec   Kind = "code_execution" // reserved cell; mapping only this step
)

// Part is one cell of a message. Fields are used per Kind and do not interfere.
type Part struct {
	Kind Kind
	Text string // text / thinking body; tool_result output text

	// image / file
	MediaType string // MIME
	Data      string // base64 (URL and Data are alternatives)
	URL       string
	Detail    string // client-requested image detail tier (low/high/auto/original), echoed upstream

	// tool_call
	ID   string          // caller-given id (tool_use id / function_call call_id)
	Name string          // function tool name; namespaced tools flattened as "ns__name" (see Tool.Namespace)
	Args json.RawMessage // JSON object (normalized parameter text); custom tools use Text instead

	// tool_result
	CallID  string
	IsError bool
	Images  []Part   // images attached to the result
	Audio   []Part   // audio in the result (echoed back as File cell with media=audio/*)
	Loads   []string // tool names loaded by a ToolSearch result (defer_loading chain)

	// thinking signature and sealed fidelity (magpie discipline)
	Signature string          // Anthropic signature / Gemini thoughtSignature
	SignedBy  string          // anthropic | responses | gemini | "" (unknown)
	Sealed    json.RawMessage // sealed cell verbatim (redacted_thinking block / reasoning item whole block)
	SealedBy  string          // anthropic | responses; Sealed is returned only to its origin-dialect builder/encoder

	// web_search (a search the platform ran for the model)
	Hits []Hit

	// ESI: dialect-private verbatim cell bytes that have no normalized
	// field (e.g. a Gemini functionCall part's thoughtSignature carrier,
	// an Anthropic content block's extras). Carried opaquely and echoed
	// back only to the same dialect's encoder; never invented cross-dialect.
	ESI json.RawMessage
}

// Hit is one result of a platform search. The normalized layer keeps only
// these four; dialect-specific fields travel via the Event RawMessage bypass.
type Hit struct {
	Title   string
	URL     string
	Snippet string // returned summary (citation text takes it)
	PageAge string // page time, "" unknown
}

// Message is one turn. Role aligns with the common subset of the dialects:
// system | user | assistant | developer | tool (the carrier turn for tool
// results, expressed by ToolResult cells in Parts).
type Message struct {
	Role  string
	Parts []Part
}

// Tool is the normalized tool declaration. The three forms are told apart by
// fields, mutually exclusive:
//  1. function (function / tool_use): Schema is a bare JSON Schema (no
//     parameters envelope);
//  2. hosted declaration (web_search etc. platform-closed-loop tools):
//     Hosted non-empty, Name is the normalized tool name ("web_search");
//  3. custom free text (Codex apply_patch/exec): Custom non-empty, Schema
//     always empty, call text travels in Part.Text.
//
// Namespaced tools (Responses namespace): Namespace non-empty, members
// recurse in Tools[] (this gateway flattens two levels only).
type Tool struct {
	Name        string // function name / hosted normalized name
	Description string
	Schema      json.RawMessage // bare JSON Schema (function form)
	Strict      bool            // client requires parameters to strictly follow schema (OpenAI strict)
	Deferred    bool            // defer_loading (ToolSearch deferred loading)
	Namespace   string          // owning namespace ("" = top level)
	Tools       []Tool          // namespace members (when Namespace is set)
	Custom      *CustomTool     // custom free-text tool (Format syntax definition)
	Hosted      string          // hosted normalized type name: web_search | code_execution | ... ("" = not hosted)
	// HostedOpts is the per-dialect parameter bypass of a hosted declaration
	// (max_uses / search_context_size etc.), consumed by the target dialect
	// builder; dropping a field with no counterpart goes through
	// ConversionDiagnostic, never silently.
	HostedOpts json.RawMessage
}

// CustomTool is the custom (free-text) tool face: Format.Type = text | grammar.
type CustomTool struct {
	Syntax     string // grammar syntax name (lark/regex) when grammar
	Definition string // grammar definition verbatim
}

// ToolChoice is the normalized tool-selection face ({Mode,Name} structured
// form of magpie's "name:<tool>" string spelling).
type ToolChoice struct {
	Mode     string // "" | auto | none | required
	Name     string // Mode=="" and Name non-empty = pin that tool
	Parallel *bool  // parallel tool-call permission (nil = unspecified)
}

// Request is the normalized shape of one model call.
type Request struct {
	Model      string
	System     string // system segment as plain text (multiple segments joined with \n\n; sealed/systemRaw fidelity lives in Raw)
	Messages   []Message
	Tools      []Tool
	ToolChoice ToolChoice
	MaxTokens  int // 0 = client omitted (upstream builder fills each dialect's default)
	Temp       *float64
	TopP       *float64
	Stop       []string
	Stream     bool
	// Reasoning face (normalized to the effort scale; each dialect builder lands its own cell)
	Effort   string // none | low | medium | high | xhigh | max ("" = unspecified)
	Thinking bool   // client wants visible reasoning (thinking on)
	ThinkOff bool   // client disabled reasoning (effort=none / thinking disabled)
	// Server-tool face (mapping this step, execution later)
	WebSearch bool            // client declared a platform search tool (hosted declaration in Tools or a dialect top-level option)
	WebAccess json.RawMessage // Responses external_web_access verbatim (cached/live), used when standing in for the search
	Advisor   string          // model name from a Messages advisor declaration ("" = none)
	// Response face
	// Conversation continuation face (Responses previous_response_id / store)
	PreviousResponseID string          // Responses previous_response_id ("" = none), passed through to a Responses upstream
	Store              *bool           // Responses store (nil = omitted; session persistence switch)
	Include            []string        // Responses include (reasoning.encrypted_content etc.), echoed per dialect
	Text               json.RawMessage // Responses text (verbosity/format); stores verbatim when format is already read into structured fields
	// Dialect-private bypass: carried verbatim, echoed back only by the same
	// dialect's builder (magpie discipline). Key = owning-dialect prefix,
	// e.g. "responses.client_metadata", "anthropic.metadata",
	// "gemini.generationConfig", "gemini.tools.googleSearch".
	Raw map[string]json.RawMessage
	// Conversion ledger (newapi shape): origin dialect + the diagnostic
	// chain of every conversion, hung on the request row for triage and
	// policy rejection.
	SourceFormat string
	Diagnostics  []ConversionDiagnostic
}

// EventKind is one step of a streaming reply. The encoder renders
// client-dialect frames per Kind; each upstream dialect's decoder translates
// upstream SSE frames into an Event stream feeding the encoder.
type EventKind int

const (
	KStart      EventKind = iota // reply begins: MsgID/Model
	KText                        // Text increment
	KThink                       // Text increment (reasoning plaintext)
	KThinkStart                  // new reasoning block begins: ID = block id (Anthropic block / Responses reasoning item)
	KSig                         // Text = signature increment, Name = signing dialect (anthropic/responses)
	KSealed                      // Text = sealed cell verbatim (JSON), Name = sealing dialect
	KToolStart                   // ID/Name = call header (parameters not yet arrived)
	KToolArgs                    // Text = parameter JSON increment fragment
	KSearch                      // Text=query, Hits=results (arrives whole, emitted after execution; see plan §5.1 dual mode)
	KAdvice                      // ID = call id, Text = advisor text (or Code = error_code)
	KStop                        // Stop = normalized stop word (stop|length|tool|filter)
	KUsage                       // Usage update (input side first, output side at close — may fire once each)
	KError                       // Text = error text, Code = source error code, Status = upstream HTTP status (when known)
	KAlive                       // content-free heartbeat (keep-alive while upstream search / long reasoning runs)
)

// Event is one streaming step.
type Event struct {
	Kind          EventKind
	Text          string
	ID            string
	Name          string
	MsgID         string
	Model         string
	Stop          string // stop | length | tool | filter (normalized; dialect verbatim in AnthropicStop)
	AnthropicStop string // Messages stop_reason verbatim (codes with no normalized counterpart are kept)
	Code          string // KError source error code / KAdvice error_code
	Status        int    // KError upstream HTTP status
	Usage         Usage
	Hits          []Hit
	// RawMessage is the dialect-private bypass of this event cell (see Hit):
	// dialect-specific fields with no normalized counterpart, echoed back
	// only into the same dialect's frames.
	RawMessage json.RawMessage
}

// Usage is the counting face (aligned with the existing usage-table口径:
// three cache cells counted separately, never blended).
type Usage struct {
	Input        int
	Output       int
	CacheRead    int
	CacheWrite   int
	CacheWrite1h int // the 1h-TTL portion of CacheWrite (Anthropic 2x billing split; 0 and unknowable when TTL is unreported)
	Reasoning    int // reasoning tokens (Responses usage.output_tokens_details.reasoning_tokens same口径)
	// InputExcludesCache marks Input as the miss-only side (Anthropic's
	// input_tokens): accounting adds CacheRead+CacheWrite to get the total.
	// OpenAI-shaped decoders leave it false because Input already includes
	// cached tokens. Carried on the event so a plugin's upstream usage shape
	// survives the pipeline without the host guessing from plugin/kind names.
	InputExcludesCache bool
}
