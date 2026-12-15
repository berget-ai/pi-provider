# Changelog

This file documents all notable changes to the project. Pi matches release
headings against the package version to show extension update notices.

## [Unreleased]

## [1.0.0] - 2026-12-16

First stable release. The extension registers the Berget AI chat catalog and
System One classifiers with Pi. It supports API keys, browser-based OAuth 2.0
Authorization Code + PKCE, and the OAuth 2.0 Device Authorization Grant.

### Added

- DeepSeek V4.1 Flash 1214 (`deepseek-ai/DeepSeek-V4.1-Flash-1214`) is now
  described as a vision, reasoning-capable model with a 256K response limit
  and `off`/`low`/`high`/`max` thinking levels, and is part of the offline
  model snapshot.

### Changed

- Breaking: The provider now requires Node.js 22.22.1 or later (was 22.19.0).
- Host Pi packages now use `"*"` peer ranges, and the provider supports Pi
  1.0.0 or later.
- Startup catalog requests now share a five-second deadline, so a stalled API
  can't delay provider registration indefinitely.
- Non-positive or unparseable `BERGET_OAUTH_TIMEOUT_MS` values now use the
  five-minute default instead of timing out immediately.
- The npm package now includes this changelog, enabling Pi to show release
  notes in extension update notices.

### Fixed

- Provider registration now falls back to a static chat-model snapshot when
  startup catalog discovery fails or times out.
- Catalog refresh now forwards the host abort signal to in-flight chat and
  classifier requests, and doesn't persist a partially cancelled refresh.
- Browser OAuth login now honours `AuthInteraction.signal`, closes the callback
  server, clears pending timers, and rejects with `Login cancelled`.
- Device OAuth login now honours `AuthInteraction.signal`, cancels polling and
  in-flight requests, and rejects with `Login cancelled`.
- An OAuth callback that arrives after the login attempt has finished now
  explains that the attempt has ended and directs the user to paste the code
  from the address bar, instead of claiming success.
