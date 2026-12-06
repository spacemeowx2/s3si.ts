# s3si GUI

## Unreleased

- Add the live recognition page: start/stop the OCR/context/temporal overlay,
  copy the OBS browser source, watch battle K/D and latency, and stream logs.
- Ship the live scripts only; the ~24 MB ONNX models download on first use and
  are verified against the release manifest.
- Offer a one-click ffmpeg download (pinned ffmpeg-static b6.0, SHA-256
  verified) when no system ffmpeg is available.
- Add recording replay as a cross-platform fallback.

## 0.1.4

- Enable signed in-app updates for the GUI.
- Fix the first SplatNet window load on WebView2.
- Ship uploader 0.6.1 and keep raw build files out of releases.
