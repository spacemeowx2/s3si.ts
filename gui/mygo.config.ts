import { defineConfig } from "mygo-cli";

// CI passes the release tag (`shell-v0.1.0`); keep the version in the app
// and in the installer names without the tag prefix.
const shellVersion =
  (process.env.S3SI_SHELL_VERSION ?? "").replace(/^shell-v/, "") || "0.1.0";

export default defineConfig({
  name: "s3si",
  slug: "s3si",
  identifier: "io.github.spacemeowx2.s3si",
  version: shellVersion,
  copyright: "© 2026 spacemeowx2",
  license: "GPL-3.0-only",
  publisher: "spacemeowx2",

  updates: {
    publicKey: "7Uba58nSgK9KXxwLQYUCztA7TOfCqWMGgA2nVzXrQv4=",
    github: "spacemeowx2/s3si.ts",
    tagPrefix: "shell-v",
    changelog: "CHANGELOG.md",
  },

  devUrl: "http://localhost:5173",
  devCommand: "npm run dev:web",
  buildCommand: "npm run build:web",
  frontendDist: "dist",
  bindings: "src/mygo.ts",
  out: "build",

  // Everything under resources/ ships with the app: the Deno runtime in
  // resources/<goos>-<goarch>/bin/, and the initial s3si bundle in
  // resources/bundle/. Both are produced by scripts/ before a build.
  resources: [],
  // Models are downloaded on demand; these patterns make sure a stray local
  // install or lockfile can never be embedded in the installer.
  resourcesExclude: [
    "**/*.md",
    "**/.gitkeep",
    "**/node_modules/**",
    "**/deno.lock",
    "**/*.onnx",
    "**/*.onnx.data",
    "**/ffmpeg",
    "**/ffmpeg.exe",
  ],

  macos: {
    minimumSystemVersion: "12.0",
    // ffmpeg's AVFoundation backend runs as a child process whose privacy
    // grants belong to this app, so the app declares why it reads a camera
    // (webcam, capture card or OBS Virtual Camera). No screen permission:
    // ffmpeg's "Capture screen" pseudo-device is filtered out of the source
    // list and never selected.
    infoPlist: {
      NSCameraUsageDescription:
        "s3si 通过摄像头读取《斯普拉遁 3》画面，用于生成直播覆盖层。",
      NSCameraUseContinuityCameraDeviceType: true,
    },
    // Deno compiles JavaScript at run time, which the hardened runtime
    // forbids unless the helper is signed with these entitlements.
    helperEntitlements: { "bin/deno": "deno.entitlements" },
  },
  linux: {
    maintainer: "spacemeowx2",
    comment: "Export Splatoon 3 battles to stat.ink and Splashcat",
    categories: ["Utility", "Network"],
  },
});
