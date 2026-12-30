// Pure limit resolution, kept separate from the TUI so it can be tested without OpenCode.

export type Threshold = { warn?: number; stop?: number }
/** Context thresholds are percentages of the model's context window and only color the status line. */
export type Limits = {
  total?: Threshold
  rate?: Threshold & { minutes?: number }
  context?: { warn?: number; error?: number }
}
export type Options = { default?: Limits; models?: Record<string, Limits> }

export type Field =
  | "total.warn"
  | "total.stop"
  | "rate.warn"
  | "rate.stop"
  | "rate.minutes"
  | "context.warn"
  | "context.error"
export const FIELDS: readonly Field[] = [
  "total.warn",
  "total.stop",
  "rate.warn",
  "rate.stop",
  "rate.minutes",
  "context.warn",
  "context.error",
]
export type Source = "default" | "model" | "session"
export type Resolved = Partial<Record<Field, { value: number; source: Source }>>

export const DEFAULT_MINUTES = 60

type Group = "total" | "rate" | "context"

export function get(limits: Limits | undefined, field: Field): number | undefined {
  const [group, key] = field.split(".") as [Group, string]
  const value = (limits?.[group] as Record<string, unknown> | undefined)?.[key]
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

export function set(limits: Limits, field: Field, value: number | undefined): Limits {
  const [group, key] = field.split(".") as [Group, string]
  const next: Limits = { total: { ...limits.total }, rate: { ...limits.rate }, context: { ...limits.context } }
  const target = next[group] as Record<string, number | undefined>
  if (value === undefined) delete target[key]
  else target[key] = value
  return next
}

// "*" matches any run of characters; everything else is literal.
function matches(pattern: string, model: string) {
  const source = pattern
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*")
  return new RegExp(`^${source}$`).test(model)
}

// Matching model patterns apply in order of length, so the most specific one wins per field.
function modelLimits(options: Options, model: string): Limits {
  return Object.entries(options.models ?? {})
    .filter(([pattern]) => matches(pattern, model))
    .sort(([a], [b]) => a.length - b.length)
    .reduce<Limits>(
      (result, [, limits]) =>
        FIELDS.reduce((acc, field) => {
          const value = get(limits, field)
          return value === undefined ? acc : set(acc, field, value)
        }, result),
      {},
    )
}

/**
 * Session overrides beat model limits, which beat the default. With several models in a session, the highest model
 * limit applies to each field.
 */
export function resolve(options: Options, models: readonly string[], session: Limits | undefined): Resolved {
  const perModel = models.map((model) => modelLimits(options, model))
  const result: Resolved = {}
  for (const field of FIELDS) {
    const override = get(session, field)
    if (override !== undefined) {
      result[field] = { value: override, source: "session" }
      continue
    }
    const fromModels = perModel.map((limits) => get(limits, field)).filter((value) => value !== undefined)
    if (fromModels.length) {
      result[field] = { value: Math.max(...fromModels), source: "model" }
      continue
    }
    const fallback = get(options.default, field)
    if (fallback !== undefined) result[field] = { value: fallback, source: "default" }
  }
  return result
}
