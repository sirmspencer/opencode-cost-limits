# opencode-cost-limits

*generated with LLM assistance*

A TUI plugin for OpenCode that warns about and stops sessions based on cost and context usage. Limits are set globally and per model in `cli.json` and can be overridden for individual sessions from a menu.

![Cost status line above the prompt](docs/status-line.png)

## Installation

### From GitHub

Add the repository to the `plugins` array in `~/.config/opencode/cli.json`. OpenCode installs Git sources through npm, so no clone is required.

```json
{
  "plugins": [
    {
      "package": "github:sirmspencer/opencode-cost-limits",
      "options": {
        "default": { "total": { "warn": 2, "stop": 5 } }
      }
    }
  ]
}
```

Append `#<tag>` or `#<commit>` to the package to pin a version.

### From a local clone

Clone the repository and reference its absolute path.

```sh
git clone https://github.com/sirmspencer/opencode-cost-limits.git ~/opencode-cost-limits
```

```json
{
  "plugins": [{ "package": "/Users/you/opencode-cost-limits", "options": {} }]
}
```

OpenCode watches local plugins and reloads them when their files change.

## Configuration

All settings live in the plugin's `options` object. Every value is optional. The status line shows only metrics that have at least one threshold; a metric with no thresholds is neither displayed nor enforced. A threshold of `0` means no limit: the metric is displayed but never warns or stops. For example, `"total": { "warn": 0 }` shows session cost without enforcing a limit.

```json
{
  "default": {
    "total": { "warn": 2, "stop": 5 },
    "rate": { "warn": 1, "stop": 3, "minutes": 60 },
    "context": { "warn": 80 }
  },
  "models": {
    "anthropic/claude-opus-*": { "total": { "warn": 10, "stop": 20 } }
  }
}
```

| Field | Unit | Meaning |
| --- | --- | --- |
| `total.warn`, `total.stop` | USD | Total session cost, including subagents. |
| `rate.warn`, `rate.stop` | USD | Cost within the rolling window. |
| `rate.minutes` | minutes | Length of the rolling window. Defaults to 60. |
| `context.warn`, `context.error` | percent | Share of the model's context window in use. Display only. |

Model keys are `provider/model` patterns in which `*` matches any characters. When several patterns match, the longest takes precedence for each field.

### Resolution

Each field resolves independently:

1. A session value set from the `/cost` menu.
2. The model limit. When a session has used several models, the highest limit among them applies.
3. The `default` value.

## Behavior

- **Status line.** A line above the composer shows each configured metric. A metric past its warn threshold is drawn in the theme's warning color; a metric past its stop or error threshold is drawn on the theme's error color.

- **Warn.** Crossing a warn threshold shows a toast once per threshold value. Raising the threshold re-arms the warning.
- **Stop.** Crossing a stop threshold interrupts the session and opens the `/cost` menu. While a session remains over a stop threshold, pressing Enter in the prompt opens the menu instead of sending. Slash commands and shell input are still accepted.
- **Menu.** `/cost` lists current spend and every field with its value and source. Enter edits a session value, a blank entry removes it, and `ctrl+r` clears all session values.

  ![Menu with a stop message](docs/menu-stop.png)

  ![Menu with session values](docs/menu-session-values.png)

## Limitations

- Cost is known only after a model step completes, so the step that crosses a stop threshold is billed in full.
- The rate window is held in memory and restarts with the TUI. The session total does not.
- Limits are enforced only while a TUI with this plugin is running.
- The Enter guard reads the focused prompt's text through the OpenTUI renderer, which is outside the documented plugin API.
