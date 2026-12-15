# Changelog

All notable changes to this project are documented here. Pi matches release
headings against the package version to show extension update notices.

## [Unreleased]

### Fixed

- Provider registration now falls back to a static chat-model snapshot when
  startup catalog discovery fails or times out.
- Catalog refresh now forwards the host abort signal to in-flight chat and
  classifier requests, and does not persist a partially cancelled refresh.
- Browser and device OAuth flows now honor `AuthInteraction.signal`, close the
  callback server, clear pending timers, and reject with `Login cancelled`.

### Changed

- Host Pi packages are declared with `"*"` peer ranges.
- The documented minimum Pi version is now 1.10.0.
