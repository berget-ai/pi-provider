# Pi extension for Berget AI

Run [Berget AI](https://berget.ai) models inside [Pi](https://pi.dev).

## Quick Start

The recommended way to get started is with the [Berget CLI](https://www.npmjs.com/package/berget):

```bash
npx berget code init   # choose Pi — installs this provider and sets it as default
pi
# Type /login → "Use a subscription" → "Berget AI" (seat)
# or paste an API key
```

## Prerequisites

- [Pi](https://pi.dev) v1.0.0 or later (verified on 1.0.0 and 1.10.0)
- A [Berget AI](https://berget.ai) account

## Installation

```bash
pi install npm:@bergetai/pi-provider
```

Restart Pi or run `/reload` to load the extension.

## Authentication

This provider supports two authentication methods. API key authentication takes precedence when both are configured.

### Using an API key

Set your API key using one of the following methods.

**Environment variable (recommended):**

```bash
export BERGET_API_KEY=your-api-key
```

**`~/.pi/agent/auth.json`:**

```json
{
  "berget": {
    "type": "api_key",
    "key": "your-api-key"
  }
}
```

**`~/.pi/agent/models.json`:**

```json
{
  "providers": {
    "berget": {
      "baseUrl": "https://api.berget.ai/v1",
      "apiKey": "your-api-key"
    }
  }
}
```

### Using a Berget Code plan

If you have a Berget Code plan, authenticate interactively through your browser:

```
/login
```

Select **"Use a subscription"** and then **"Berget AI"**.

## Usage

Once authenticated, Berget AI models are available in Pi. Select one with:

```
/model
```

Or cycle through models with `Ctrl+P`. Models are prefixed with `berget/`.

List all available models from the command line:

```bash
pi --list-models
```

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md) for development setup, testing, and architecture details.

## Licence

MIT
