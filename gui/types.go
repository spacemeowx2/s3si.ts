package main

import "time"

// ProfileMeta is the GUI-side metadata of a profile. The Nintendo and
// exporter credentials live in profile.json, which s3si.ts owns.
type ProfileMeta struct {
	ID              string     `json:"id"`
	Name            string     `json:"name"`
	Enabled         bool       `json:"enabled"`
	PausedByTray    bool       `json:"pausedByTray,omitempty"`
	IntervalMinutes int        `json:"intervalMinutes"`
	Exporters       []string   `json:"exporters"`
	CreatedAt       time.Time  `json:"createdAt"`
	LastRunAt       *time.Time `json:"lastRunAt,omitempty"`
	LastSuccessAt   *time.Time `json:"lastSuccessAt,omitempty"`
	NextRunAt       *time.Time `json:"nextRunAt,omitempty"`
	LastError       string     `json:"lastError,omitempty"`
	LastUploaded    int        `json:"lastUploaded,omitempty"`
}

// ProfileView is what the frontend sees of one profile.
type ProfileView struct {
	ID               string   `json:"id"`
	Name             string   `json:"name"`
	Dir              string   `json:"dir"`
	ProfilePath      string   `json:"profilePath"`
	Enabled          bool     `json:"enabled"`
	IntervalMinutes  int      `json:"intervalMinutes"`
	Exporters        []string `json:"exporters"`
	UserLang         string   `json:"userLang"`
	NxapiClientId    string   `json:"nxapiClientId"`
	StatInkApiKey    string   `json:"statInkApiKey"`
	SplashcatApiKey  string   `json:"splashcatApiKey"`
	TokenFile        string   `json:"tokenFile"`
	FileExportPath   string   `json:"fileExportPath"`
	CacheDir         string   `json:"cacheDir"`
	HasSessionToken  bool     `json:"hasSessionToken"`
	HasGToken        bool     `json:"hasGToken"`
	NxapiConsent     bool     `json:"nxapiConsent"`
	LastRunAt        string   `json:"lastRunAt"`
	LastSuccessAt    string   `json:"lastSuccessAt"`
	NextRunAt        string   `json:"nextRunAt"`
	LastError        string   `json:"lastError"`
	SetupError       string   `json:"setupError"`
	LastUploaded     int      `json:"lastUploaded"`
	Running          bool     `json:"running"`
	LogPath          string   `json:"logPath"`
	ProfileSizeLabel string   `json:"profileSizeLabel"`
}

// ProfileInput carries the editable fields of a profile.
type ProfileInput struct {
	ID              string   `json:"id"`
	Name            string   `json:"name"`
	Enabled         bool     `json:"enabled"`
	IntervalMinutes int      `json:"intervalMinutes"`
	Exporters       []string `json:"exporters"`
	UserLang        string   `json:"userLang"`
	NxapiClientId   string   `json:"nxapiClientId"`
	StatInkApiKey   string   `json:"statInkApiKey"`
	SplashcatApiKey string   `json:"splashcatApiKey"`
	TokenFile       string   `json:"tokenFile"`
	FileExportPath  string   `json:"fileExportPath"`
	CacheDir        string   `json:"cacheDir"`
}

// LogEntry is one line of an s3si run.
type LogEntry struct {
	ProfileID string `json:"profileId"`
	At        string `json:"at"`
	Stream    string `json:"stream"`
	Text      string `json:"text"`
}

// UploadProgress is the live phase of one profile's upload. Phase is a stable
// key the frontend localizes; Message carries a path or URL when one is known.
type UploadProgress struct {
	ProfileID string `json:"profileId"`
	Phase     string `json:"phase"`
	Target    string `json:"target"`
	Current   int    `json:"current"`
	Total     int    `json:"total"`
	Percent   int    `json:"percent"`
	Message   string `json:"message"`
	Active    bool   `json:"active"`
	UpdatedAt string `json:"updatedAt"`
}

// BattlePlayer is one player line in a VS scoreboard.
type BattlePlayer struct {
	Name     string `json:"name"`
	IsMyself bool   `json:"isMyself"`
	Weapon   string `json:"weapon"`
	WeaponID string `json:"weaponId"`
	Kills    int    `json:"kills"`
	Deaths   int    `json:"deaths"`
	Assists  int    `json:"assists"`
	Specials int    `json:"specials"`
	Paint    int    `json:"paint"`
}

// BattleTeam is one team in a VS scoreboard.
type BattleTeam struct {
	Judgement  string         `json:"judgement"`
	PaintRatio *float64       `json:"paintRatio"`
	Score      *int           `json:"score"`
	Players    []BattlePlayer `json:"players"`
}

// CoopMember is one Salmon Run player summary.
type CoopMember struct {
	Name       string `json:"name"`
	Weapon     string `json:"weapon"`
	GoldenEggs int    `json:"goldenEggs"`
	PowerEggs  int    `json:"powerEggs"`
	Rescues    int    `json:"rescues"`
	Rescued    int    `json:"rescued"`
	Defeated   int    `json:"defeated"`
}

// CoopWave is one wave in a Salmon Run run.
type CoopWave struct {
	Number    int    `json:"number"`
	Event     string `json:"event"`
	Water     int    `json:"water"`
	Delivered int    `json:"delivered"`
	Quota     int    `json:"quota"`
	Golden    int    `json:"golden"`
}

// BattleRecord is one row in the local battle history. It is derived from the
// JSON files the "file" exporter writes, so the GUI never has to scrape logs.
type BattleRecord struct {
	ID         string       `json:"id"`
	Kind       string       `json:"kind"` // VS | COOP
	PlayedAt   string       `json:"playedAt"`
	Mode       string       `json:"mode"` // REGULAR | BANKARA | X_MATCH | LEAGUE | PRIVATE | FEST
	Rule       string       `json:"rule"` // localized rule name from SplatNet
	RuleID     string       `json:"ruleId"`
	Stage      string       `json:"stage"`
	StageID    string       `json:"stageId"`
	Result     string       `json:"result"` // WIN | LOSE | DRAW | CLEARED | FAILED
	Knockout   string       `json:"knockout"`
	Duration   int          `json:"duration"`
	Kills      int          `json:"kills"`
	Deaths     int          `json:"deaths"`
	Assists    int          `json:"assists"`
	Specials   int          `json:"specials"`
	Weapon     string       `json:"weapon"`
	WeaponID   string       `json:"weaponId"`
	Grade      string       `json:"grade"`
	GoldenEggs int          `json:"goldenEggs"`
	PowerEggs  int          `json:"powerEggs"`
	Boss       string       `json:"boss"`
	BossID     string       `json:"bossId"`
	Cleared    bool         `json:"cleared"`
	Waves      int          `json:"waves"`
	Awards     []string     `json:"awards"`
	MyTeam     BattleTeam   `json:"myTeam"`
	OtherTeams []BattleTeam `json:"otherTeams"`
	Members    []CoopMember `json:"members"`
	CoopWaves  []CoopWave   `json:"coopWaves"`
	DangerRate float64      `json:"dangerRate"`
	JobScore   int          `json:"jobScore"`
	JobRate    float64      `json:"jobRate"`
}

// HistoryView is the local battle history plus the directory it was read from.
type HistoryView struct {
	Items      []BattleRecord `json:"items"`
	Total      int            `json:"total"`
	ExportPath string         `json:"exportPath"`
}

// RuntimeView describes the bundled Deno runtime and the shell's versions.
type RuntimeView struct {
	ShellVersion       string `json:"shellVersion"`
	DenoVersion        string `json:"denoVersion"`
	DenoPath           string `json:"denoPath"`
	LoginMode          string `json:"loginMode"`
	Language           string `json:"language"`
	LanguagePreference string `json:"languagePreference"`
	CloseAction        string `json:"closeAction"`
	DataDir            string `json:"dataDir"`
}

// LoginUpdate is pushed while a Nintendo login runs.
type LoginUpdate struct {
	ProfileID string `json:"profileId"`
	State     string `json:"state"`
	Message   string `json:"message"`
	URL       string `json:"url"`
	Mode      string `json:"mode"`
}

// Notice is a small message for the UI.
type Notice struct {
	Kind    string `json:"kind"`
	Message string `json:"message"`
}

// AppInfo describes the application.
type AppInfo struct {
	Version  string `json:"version"`
	Platform string `json:"platform"`
	DataDir  string `json:"dataDir"`
}

// RepairResult is returned by the elevated repair process and by Core's
// post-repair self-test.
type RepairResult struct {
	OK               bool   `json:"ok"`
	StoppedProcesses int    `json:"stoppedProcesses"`
	CleanedTempFiles int    `json:"cleanedTempFiles"`
	LayoutVerified   bool   `json:"layoutVerified"`
	Message          string `json:"message,omitempty"`
}

// Settings are the GUI's own preferences.
type Settings struct {
	LoginMode   string `json:"loginMode"`
	Language    string `json:"language"`
	CloseAction string `json:"closeAction,omitempty"`
}

// LiveSettings are the GUI-side preferences of the live overlay server.
// They live in <user data>/live.json, not in settings.json.
type LiveSettings struct {
	// SchemaVersion tracks one-shot settings migrations. Legacy files have no
	// version (0); v2 self-heals the zero-struct corruption that reset
	// AutoLayout and Team to false.
	SchemaVersion    int    `json:"schemaVersion,omitempty"`
	SourceKind       string `json:"sourceKind"` // "live" or "file"
	Source           string `json:"source"`
	File             string `json:"file"`
	Loop             bool   `json:"loop"`
	Realtime         bool   `json:"realtime"`
	Port             int    `json:"port"`
	FPS              int    `json:"fps"`
	AutoLayout       bool   `json:"autoLayout"`
	Team             bool   `json:"team"`
	LLM              bool   `json:"llm"`
	LLMUrl           string `json:"llmUrl"`
	LLMModel         string `json:"llmModel"`
	LLMAPIKey        string `json:"llmApiKey,omitempty"`
	LLMConsent       string `json:"llmConsent,omitempty"` // approval bound to the selected remote endpoint and model
	ReplayLLM        bool   `json:"replayLlm"`
	ReplayLLMUrl     string `json:"replayLlmUrl"`
	ReplayLLMModel   string `json:"replayLlmModel"`
	ReplayLLMAPIKey  string `json:"replayLlmApiKey,omitempty"`
	ReplayLLMConsent string `json:"replayLlmConsent,omitempty"`
	OffsetX          int    `json:"offsetX"`
	OffsetY          int    `json:"offsetY"`
	ModelsBaseURL    string `json:"modelsBaseUrl"`
	FFmpegPath       string `json:"ffmpegPath"`
	FFmpegBaseURL    string `json:"ffmpegBaseUrl"`
	StartOnLaunch    bool   `json:"startOnLaunch"`
	AutoRestart      bool   `json:"autoRestart"`
	// LanCompanion serves the read-only /companion screen to phones and
	// tablets on the local network. Off by default: the live server stays
	// bound to 127.0.0.1 unless the streamer opts in.
	LanCompanion bool `json:"lanCompanion"`
	// LanIP is the private IPv4 advertised in the scan URL. Empty means "pick
	// the best active interface", which also covers a network change.
	LanIP string `json:"lanIP"`
	// LanToken is the short per-install secret embedded in the scan URL. It is
	// only enforced for non-loopback peers, so the OBS overlay is unaffected.
	LanToken string `json:"lanToken"`
	// UILang is the game's display language for the kill-feed / death-banner
	// grammar: "auto" (default, detected from the first readable rows),
	// "zh-Hans", "zh-Hant", "ja" or "en". It is passed through as --ui-lang.
	UILang       string `json:"uiLang"`
	ReplayUILang string `json:"replayUiLang"`
	ReplayFPS    int    `json:"replayFps"`
	ReplayNoTeam bool   `json:"replayNoTeam"`
	// ExperienceProgramConsent is the explicit three-state choice:
	// "unset" (ask on next launch), "accepted" (anonymous accuracy reports
	// may be sent automatically when a mismatch is detected), or "declined"
	// (never send automatically; explicit single-match feedback still works).
	ExperienceProgramConsent string `json:"experienceProgramConsent"`
	// RecordingDir is an optional local folder of gameplay recordings. When
	// set, a finished match is paired with the overlapping file and written to
	// match-bundles/<sample_id>.json for offline replay.
	RecordingDir string `json:"recordingDir"`
}

// MatchCounts is the slice of a battle the live pipeline actually recognizes.
// Specials and paint are intentionally absent: the overlay does not count
// them, and a missing value must not look like a zero.
type MatchCounts struct {
	Kills   int `json:"kills"`
	Deaths  int `json:"deaths"`
	Assists int `json:"assists"`
}

// MatchTruth is the SplatNet battle record aligned to a recent match.
type MatchTruth struct {
	BattleID string `json:"battleId"`
	PlayedAt string `json:"playedAt"`
	Mode     string `json:"mode"`
	Rule     string `json:"rule"`
	Stage    string `json:"stage"`
	Weapon   string `json:"weapon"`
	Result   string `json:"result"`
	Duration int    `json:"duration"`
	Kills    int    `json:"kills"`
	Deaths   int    `json:"deaths"`
	Assists  int    `json:"assists"`
	Specials int    `json:"specials"`
}

// MatchFieldDiff is one recognized-vs-truth count. Match is true when the two
// agree exactly, so the renderer can color agreement without re-deriving it.
type MatchFieldDiff struct {
	Field string `json:"field"` // kills | deaths | assists
	Local int    `json:"local"`
	Truth int    `json:"truth"`
	Delta int    `json:"delta"`
	Match bool   `json:"match"`
}

// MatchEvent is one sparse counter change in battle seconds. It is the
// desensitized timeline sent with experience-program reports and stored in the
// local bundle.
type MatchEvent struct {
	T       float64 `json:"t"`
	Kind    string  `json:"kind"` // kill | death | assist
	Kills   int     `json:"kills"`
	Deaths  int     `json:"deaths"`
	Assists int     `json:"assists"`
}

// RecordingRef points at the local recording paired with a match.
type RecordingRef struct {
	Path           string  `json:"path"`
	FileName       string  `json:"fileName"`
	StartOffsetSec float64 `json:"startOffsetSec"`
	EndOffsetSec   float64 `json:"endOffsetSec"`
	DurationSec    float64 `json:"durationSec"`
}

// RecentMatch is one finished live battle shown in the Live tab. It is
// persisted locally; nothing here is uploaded except the whitelisted
// telemetry/feedback fields built from it.
type RecentMatch struct {
	SampleID   string           `json:"sampleId"`
	StartedAt  string           `json:"startedAt"`
	EndedAt    string           `json:"endedAt"`
	BattleID   int              `json:"battleId"`
	Recognized MatchCounts      `json:"recognized"`
	TeamKills  int              `json:"teamKills"`
	TeamDeaths int              `json:"teamDeaths"`
	SourceKind string           `json:"sourceKind"`
	Events     []MatchEvent     `json:"events"`
	Truth      *MatchTruth      `json:"truth"`
	Diffs      []MatchFieldDiff `json:"diffs"`
	AlignNote  string           `json:"alignNote"`
	Recording  *RecordingRef    `json:"recording"`
	Telemetry  string           `json:"telemetry"` // pending|sent|exact|unset|declined|unconfigured|error
	FeedbackAt string           `json:"feedbackAt"`
}

// MatchDataSettings is the Settings → experience program slice. It is stored
// in live.json, next to the other live preferences. The receiver endpoint is
// intentionally not user-editable; S3SI_SHARE_ENDPOINT overrides it for
// development.
type MatchDataSettings struct {
	ExperienceProgramConsent string `json:"experienceProgramConsent"`
	RecordingDir             string `json:"recordingDir"`
}

// MatchFeedbackInput is what the one-click "not accurate" dialog submits.
type MatchFeedbackInput struct {
	SampleID     string   `json:"sampleId"`
	Reasons      []string `json:"reasons"`
	Note         string   `json:"note"`
	VodURL       string   `json:"vodUrl"`
	VodTimestamp string   `json:"vodTimestamp"`
}

// SupportReportInput is the "upload logs" dialog. ProfileID is empty when the
// report is sent from the Live page, which only has the live log.
type SupportReportInput struct {
	Note      string `json:"note"`
	ProfileID string `json:"profileId"`
}

// SupportReportResult carries the receipt id so the user can quote it.
type SupportReportResult struct {
	ReportID string `json:"reportId"`
	Status   string `json:"status"`
	LogLines int    `json:"logLines"`
}

// MatchFeedbackResult reports where the report went without echoing secrets.
type MatchFeedbackResult struct {
	SampleID string `json:"sampleId"`
	Status   string `json:"status"` // stored | duplicate
}

// OverlayModuleLayout is one overlay panel's offset, scale and visibility.
// Offsets are relative to the CSS default in nominal 1920x1080 pixels.
type OverlayModuleLayout struct {
	X       int     `json:"x"`
	Y       int     `json:"y"`
	Scale   float64 `json:"scale"`
	Visible bool    `json:"visible"`
}

// OverlayModules holds every customizable panel of the OBS overlay.
type OverlayModules struct {
	Score   OverlayModuleLayout `json:"score"`
	Team    OverlayModuleLayout `json:"team"`
	Victims OverlayModuleLayout `json:"victims"`
	Chart   OverlayModuleLayout `json:"chart"`
	Multi   OverlayModuleLayout `json:"multi"`
}

// OverlayLayout is the document the GUI editor writes and the overlay reads.
type OverlayLayout struct {
	Version int            `json:"version"`
	Modules OverlayModules `json:"modules"`
	// PostMatchLingerSec keeps the final stats panel on screen after a battle
	// ends. 0 hides it immediately; the overlay server clamps it to 0-60.
	PostMatchLingerSec int `json:"postMatchLingerSec"`
	// ChartStyle selects the left-side timeline renderer: "advantage" (the
	// zero-axis team-kill-diff chart) or "classic" (the original two-scale
	// K/D line chart). Both renderers ship in overlay.html.
	ChartStyle string `json:"chartStyle"`
}

// LiveSource is one capture device reported by the platform backend.
type LiveSource struct {
	// Name is the canonical value persisted in settings, e.g. "v4l2:/dev/video0".
	Name string `json:"name"`
	// Label is the human-readable device name; falls back to Name in the UI.
	Label string `json:"label"`
	Kind  string `json:"kind"`
}

// LiveModel progress is shown while models download on demand.
type LiveProgress struct {
	Label string `json:"label"`
	Done  int64  `json:"done"`
	Total int64  `json:"total"`
}

// LiveHealth is the slice of /healthz used by the live page.
type LiveHealth struct {
	ReplayAnalysis string `json:"replayAnalysis,omitempty"`
	ReplayPercent  int    `json:"replayPercent,omitempty"`

	EntryState  string  `json:"entryState,omitempty"`
	TimerValid  bool    `json:"timerValid"`
	TimerSource string  `json:"timerSource,omitempty"`
	Active      bool    `json:"active"`
	Error       string  `json:"error"`
	BattleID    int     `json:"battleId"`
	Kills       int     `json:"kills"`
	Deaths      int     `json:"deaths"`
	Assists     int     `json:"assists"`
	AliveSelf   int     `json:"aliveSelf"`
	AliveEnemy  int     `json:"aliveEnemy"`
	TeamKills   int     `json:"teamKills"`
	TeamDeaths  int     `json:"teamDeaths"`
	BattleT     float64 `json:"battleT"`
	Timer       float64 `json:"timer"`
	HasTimer    bool    `json:"hasTimer"`
	FPS         float64 `json:"fps"`
	Scene       string  `json:"scene"`
	Context     string  `json:"context"`
	HMM         string  `json:"hmm"`
	Confidence  float64 `json:"confidence"`
	LagMs       float64 `json:"lagMs"`
	ProcessMs   float64 `json:"processMs"`
	// Status is the server's own verdict ("smooth" | "waiting" | "lagging" |
	// "dropping"), so the pill cannot disagree with the lag/frame-budget numbers.
	// Empty when an older server did not report /healthz.health.
	Status string `json:"status"`
	// Reason names the worst symptom ("capture" | "stall" | "lag" |
	// "processing" | "throughput" | "queue" | "dropped") and picks the label.
	Reason string `json:"reason"`
	// FrameBudgetMs is 1000 / target fps; ProcessMs above it means the CPU
	// cannot keep up even with an empty queue.
	FrameBudgetMs float64 `json:"frameBudgetMs"`
	TargetFPS     float64 `json:"targetFps"`
	// FPSActual is the measured processing rate, never the configured target.
	FPSActual float64 `json:"fpsActual"`
	// FramesTotal is 0 until the first frame is analysed; the pill shows
	// "waiting for picture" instead of a green "running smoothly" then.
	FramesTotal int `json:"framesTotal"`
	// LastFrameAgeMs is the time since the last frame finished (-1: none yet).
	LastFrameAgeMs int `json:"lastFrameAgeMs"`
	// CaptureDroppedFrames / CaptureDropsRecent count frames ffmpeg (dshow)
	// dropped upstream before this process saw them, so a starved capture is
	// visible even with an empty mailbox queue.
	CaptureDroppedFrames int `json:"captureDroppedFrames"`
	CaptureDropsRecent   int `json:"captureDropsRecent"`
	// CaptureReadMs/CaptureBlocked... report frame read latency and blocked
	// capture-link stalls (e.g. OBS GPU adapter error 43) that can silently
	// lose kills/deaths even when no drop line is printed.
	CaptureReadMs             int     `json:"captureReadMs"`
	CaptureMaxReadMs          int     `json:"captureMaxReadMs"`
	CaptureBlockedReads       int     `json:"captureBlockedReads"`
	CaptureBlockedRecent      int     `json:"captureBlockedRecent"`
	CaptureBlockedConsecutive int     `json:"captureBlockedConsecutive"`
	CaptureBlockedTotalMs     int     `json:"captureBlockedTotalMs"`
	CaptureCurrentBlockMs     int     `json:"captureCurrentBlockMs"`
	CaptureWarning            bool    `json:"captureWarning"`
	QueueDepth                int     `json:"queueDepth"`
	QueueMs                   float64 `json:"queueMs"`
	DroppedFrames             int     `json:"droppedFrames"`
	LayoutX                   int     `json:"layoutX"`
	LayoutY                   int     `json:"layoutY"`
	HasLayout                 bool    `json:"hasLayout"`
	Translation               string  `json:"translation,omitempty"`
}

// LiveStatus is the live server state pushed to the page.
type LiveStatus struct {
	EnvironmentOnly bool          `json:"environmentOnly"`
	State           string        `json:"state"` // stopped|preparing|starting|running|reconnecting|error
	Message         string        `json:"message"`
	Error           string        `json:"error"`
	Running         bool          `json:"running"`
	URL             string        `json:"url"`
	ReplayURL       string        `json:"replayUrl"`
	Port            int           `json:"port"`
	SourceKind      string        `json:"sourceKind"`
	Source          string        `json:"source"`
	StartedAt       string        `json:"startedAt"`
	UptimeSeconds   int           `json:"uptimeSeconds"`
	Clients         int           `json:"clients"`
	OBSClients      int           `json:"obsClients"`
	OBSRunning      bool          `json:"obsRunning"`
	Mode            string        `json:"mode"`
	Health          *LiveHealth   `json:"health"`
	Progress        *LiveProgress `json:"progress"`
	ModelsReady     bool          `json:"modelsReady"`
	ModelsBytes     int64         `json:"modelsBytes"`
	ModelsTotal     int64         `json:"modelsTotal"`
	LogPath         string        `json:"logPath"`
	AutoRestart     bool          `json:"autoRestart"`
	// CompanionURL is the LAN scan address (token included) when the companion
	// is enabled; empty when it is off. The overlay URL above stays loopback.
	CompanionURL string `json:"companionUrl"`
	// CompanionActive reports that the running server was actually started
	// with --lan. Toggling the setting mid-session needs a restart.
	CompanionActive bool `json:"companionActive"`
}

// LiveInfo is the preflight report shown before starting.
type LiveInfo struct {
	Platform        string `json:"platform"`
	Supported       bool   `json:"supported"`
	SupportedDetail string `json:"supportedDetail"`
	// CameraPermission is macOS's AVFoundation camera grant ("authorized",
	// "denied", "restricted", "notDetermined"), empty elsewhere. Live capture
	// reads cameras and virtual cameras; no screen grant is requested.
	CameraPermission    string `json:"cameraPermission"`
	DenoPath            string `json:"denoPath"`
	DenoVersion         string `json:"denoVersion"`
	DenoError           string `json:"denoError"`
	FFmpegPath          string `json:"ffmpegPath"`
	FFmpegVersion       string `json:"ffmpegVersion"`
	FFmpegError         string `json:"ffmpegError"`
	FFmpegDownloadable  bool   `json:"ffmpegDownloadable"`
	FFmpegDownloadSize  int64  `json:"ffmpegDownloadSize"`
	FFmpegDownloadError string `json:"ffmpegDownloadError"`
	ModelsReady         bool   `json:"modelsReady"`
	ModelsBytes         int64  `json:"modelsBytes"`
	ModelsTotal         int64  `json:"modelsTotal"`
	RuntimeRoot         string `json:"runtimeRoot"`
	ScriptVersion       string `json:"scriptVersion"`
	ScriptError         string `json:"scriptError"`
	LogPath             string `json:"logPath"`
	Port                int    `json:"port"`
	PortAvailable       bool   `json:"portAvailable"`
	ConfiguredSource    string `json:"configuredSource"`
	// LanIPs lists active private IPv4 addresses, best candidate first, for
	// the companion picker. Virtual adapters, loopback and CGNAT are filtered.
	LanIPs []string `json:"lanIPs"`
}
