package main

import "time"

// ProfileMeta is the GUI-side metadata of a profile. The Nintendo and
// exporter credentials live in profile.json, which s3si.ts owns.
type ProfileMeta struct {
	ID              string     `json:"id"`
	Name            string     `json:"name"`
	Enabled         bool       `json:"enabled"`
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

// RuntimeView describes the bundled Deno and s3si runtime.
type RuntimeView struct {
	ShellVersion       string `json:"shellVersion"`
	DenoVersion        string `json:"denoVersion"`
	DenoPath           string `json:"denoPath"`
	S3siVersion        string `json:"s3siVersion"`
	S3siPath           string `json:"s3siPath"`
	S3siSource         string `json:"s3siSource"`
	S3siCommit         string `json:"s3siCommit"`
	Repo               string `json:"repo"`
	AutoCheckUpdate    bool   `json:"autoCheckUpdate"`
	LoginMode          string `json:"loginMode"`
	Language           string `json:"language"`
	LanguagePreference string `json:"languagePreference"`
	UpdateAvailable    bool   `json:"updateAvailable"`
	LatestVersion      string `json:"latestVersion"`
	DataDir            string `json:"dataDir"`
}

// UpdateInfo reports an available s3si bundle.
type UpdateInfo struct {
	Current     string `json:"current"`
	Latest      string `json:"latest"`
	Available   bool   `json:"available"`
	Notes       string `json:"notes"`
	URL         string `json:"url"`
	PublishedAt string `json:"publishedAt"`
}

// ShellUpdate reports an available GUI release.
type ShellUpdate struct {
	Current   string `json:"current"`
	Latest    string `json:"latest"`
	Available bool   `json:"available"`
	URL       string `json:"url"`
	Notes     string `json:"notes"`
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

// Settings are the GUI's own preferences.
type Settings struct {
	S3siRepo        string     `json:"s3siRepo"`
	AutoCheckUpdate bool       `json:"autoCheckUpdate"`
	LoginMode       string     `json:"loginMode"`
	Language        string     `json:"language"`
	LastUpdateCheck *time.Time `json:"lastUpdateCheck,omitempty"`
	S3siVersion     string     `json:"s3siVersion,omitempty"`
}
