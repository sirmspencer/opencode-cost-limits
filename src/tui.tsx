import { Plugin } from "@opencode/plugin/tui"
import { createMemo, createSignal, For, Show } from "solid-js"
import { DEFAULT_MINUTES, FIELDS, get, resolve, set, type Field, type Limits, type Options } from "./limits"

type SessionState = {
  /** Per-session overrides, set only from the session menu. */
  limits?: Limits
  /** Warn thresholds already shown, by value, so raising a limit re-arms its warning. */
  acked?: Partial<Record<"total.warn" | "rate.warn", number>>
}

type Step = { time: number; cost: number }

const LABELS: Record<Field, string> = {
  "total.warn": "Total warn",
  "total.stop": "Total stop",
  "rate.warn": "Rate warn",
  "rate.stop": "Rate stop",
  "rate.minutes": "Rate window (minutes)",
  "context.warn": "Context warn (%)",
  "context.error": "Context error (%)",
}

const money = (value: number) => `$${value.toFixed(2)}`

// Describes the cli.json options to opencode-config, which shows them as a form. Nothing else reads it.
const HINTS: Record<Field, { label: string; description: string; min: number; max?: number; default?: number }> = {
  "total.warn": { label: "Total warn ($)", description: "Warn once a session costs this much. 0 shows the cost without a limit", min: 0 },
  "total.stop": { label: "Total stop ($)", description: "Interrupt the session at this cost", min: 0 },
  "rate.warn": { label: "Rate warn ($)", description: "Warn when the cost within the rate window reaches this", min: 0 },
  "rate.stop": { label: "Rate stop ($)", description: "Interrupt when the cost within the rate window reaches this", min: 0 },
  "rate.minutes": { label: "Rate window (minutes)", description: "Length of the rate window", min: 1, default: DEFAULT_MINUTES },
  "context.warn": { label: "Context warn (%)", description: "Color the context yellow at this share of the window", min: 0, max: 100 },
  "context.error": { label: "Context error (%)", description: "Color the context red at this share of the window", min: 0, max: 100 },
}
const limitFields = (prefix: string) =>
  FIELDS.map((field) => {
    const label = HINTS[field].label
    return { key: field.split("."), type: "number" as const, ...HINTS[field], label: prefix ? `${prefix}${label.charAt(0).toLowerCase()}${label.slice(1)}` : label }
  })
const DESCRIPTOR = {
  version: 1,
  title: "Cost limits",
  description: "Default limits for every session, and limits per model pattern. Session values are set with /cost.",
  options: [
    ...limitFields("Default ").map((field) => ({ ...field, key: ["default", ...field.key] })),
    {
      key: ["models"],
      type: "record" as const,
      label: "Per model",
      keyType: "model" as const,
      keyLabel: "Model pattern such as anthropic/*. When a session uses several models, the highest limit applies.",
      fields: limitFields(""),
    },
  ],
}
const REGISTRY = Symbol.for("opencode-config.plugins")
// Matches the TUI's Locale.number so counts read the same as the built-in footer.
const tokens = (value: number) =>
  value >= 999_950 ? `${(value / 1_000_000).toFixed(1)}M` : value >= 1000 ? `${(value / 1000).toFixed(1)}K` : `${value}`

export default Plugin.define({
  id: "cost-limits",
  setup(context) {
    const options = context.options as Options
    const registry = ((globalThis as Record<symbol, unknown>)[REGISTRY] ??= new Map()) as Map<string, unknown>
    registry.set(import.meta.url, DESCRIPTOR)
    const theme = context.theme
    const [sessions, updateSessions] = context.storage.store<Record<string, SessionState>>("sessions", { initial: {} })
    // Step costs for the rate window. In memory only, so the rate restarts with the TUI.
    const [steps, updateSteps] = context.storage.memory<Record<string, Step[]>>("steps", { initial: {} })
    // Ticks so the rate decays on screen while nothing is running.
    const [now, setNow] = createSignal(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 30_000)
    const stopping = new Map<string, number>()
    let menuOpen = false

    const root = (sessionID: string) => context.data.session.root(sessionID)

    // Models used in the session plus the prompt's current model when this session is on screen.
    function models(sessionID: string) {
      const keys = new Set<string>()
      for (const id of context.data.session.family(sessionID)) {
        for (const message of context.data.session.message.list(id)) {
          if (message.type === "assistant") keys.add(`${message.model.providerID}/${message.model.id}`)
        }
      }
      const route = context.ui.router.current()
      const current = context.ui.model.current()
      if (current && route.type === "session" && root(route.sessionID) === sessionID)
        keys.add(`${current.providerID}/${current.modelID}`)
      return [...keys]
    }

    const limits = (sessionID: string) => resolve(options, models(sessionID), sessions[sessionID]?.limits)
    const minutes = (sessionID: string) => {
      const value = limits(sessionID)["rate.minutes"]?.value
      return value !== undefined && value > 0 ? value : DEFAULT_MINUTES
    }
    /** A threshold of 0 means "no limit": the metric still shows in the status line but never warns or stops. */
    const active = (resolved: ReturnType<typeof limits>, field: Field) => {
      const value = resolved[field]?.value
      return value !== undefined && value > 0 ? value : undefined
    }

    function rate(sessionID: string, at = Date.now()) {
      const since = at - minutes(sessionID) * 60_000
      return (steps[sessionID] ?? []).filter((step) => step.time >= since).reduce((sum, step) => sum + step.cost, 0)
    }

    // Same measure as the built-in sidebar: the last assistant message's tokens against the model's context limit.
    function contextUsage(sessionID: string) {
      const messages = context.data.session.message.list(sessionID)
      const last = [...messages].reverse().find((message) => message.type === "assistant" && message.tokens)
      if (!last || last.type !== "assistant" || !last.tokens) return
      const t = last.tokens
      const total = t.input + t.output + t.reasoning + t.cache.read + t.cache.write
      if (total <= 0) return
      const location = context.data.session.get(sessionID)?.location
      const model = context.data.location.model
        .list(location)
        ?.find((item) => item.providerID === last.model.providerID && item.id === last.model.id)
      const limit = model?.limit.context
      return { total, percent: limit ? Math.round((total / limit) * 100) : undefined }
    }

    async function interrupt(sessionID: string, reason: string) {
      // A run can start several steps before the interrupt lands; act once.
      const last = stopping.get(sessionID)
      if (last && Date.now() - last < 5_000) return
      stopping.set(sessionID, Date.now())
      await context.client.session.interrupt({ sessionID }).catch((error: unknown) => {
        context.ui.toast.show({ message: `Cost limit: interrupt failed: ${String(error)}`, variant: "error" })
      })
      showStop(sessionID, reason)
    }

    /** Why the session is over a stop limit, or undefined when it may run. */
    function stopReason(sessionID: string, at = Date.now()) {
      const resolved = limits(sessionID)
      const spent = context.data.session.cost(sessionID)
      const recent = rate(sessionID, at)
      const totalStop = active(resolved, "total.stop")
      if (totalStop !== undefined && spent >= totalStop)
        return `Stopped: ${money(spent)} spent, limit ${money(totalStop)}`
      const rateStop = active(resolved, "rate.stop")
      if (rateStop !== undefined && recent >= rateStop)
        return `Stopped: ${money(recent)} in ${minutes(sessionID)}m, limit ${money(rateStop)}`
    }

    function check(sessionID: string, phase: "started" | "ended") {
      const resolved = limits(sessionID)
      const spent = context.data.session.cost(sessionID)
      const recent = rate(sessionID)
      const window = minutes(sessionID)

      const reason = stopReason(sessionID)
      if (reason) return interrupt(sessionID, reason)

      // Warnings only after a step, when the cost has changed.
      if (phase !== "ended") return
      const acked = sessions[sessionID]?.acked ?? {}
      const totalWarn = active(resolved, "total.warn")
      if (totalWarn !== undefined && spent >= totalWarn && acked["total.warn"] !== totalWarn)
        return warn(sessionID, "total.warn", totalWarn, `Warning: ${money(spent)} spent, warn at ${money(totalWarn)}`)
      const rateWarn = active(resolved, "rate.warn")
      if (rateWarn !== undefined && recent >= rateWarn && acked["rate.warn"] !== rateWarn)
        return warn(sessionID, "rate.warn", rateWarn, `Warning: ${money(recent)} in ${window}m, warn at ${money(rateWarn)}`)
    }

    function warn(sessionID: string, field: "total.warn" | "rate.warn", value: number, reason: string) {
      // The toast counts as acknowledging this threshold; warnings do not open the menu.
      void updateSessions((draft) => {
        const state = (draft[sessionID] ??= {})
        state.acked = { ...state.acked, [field]: value }
      })
      context.ui.toast.show({ message: reason, variant: "warning" })
    }

    // The menu shows the stop reason itself. Fall back to a toast only when another menu is already open.
    function showStop(sessionID: string, reason: string) {
      if (menuOpen) context.ui.toast.show({ message: reason, variant: "error" })
      else void menu(sessionID)
    }

    function parse(input: string): number | undefined | "invalid" {
      const text = input.trim().replace(/^\$/, "")
      if (text === "") return undefined
      const value = Number(text)
      return Number.isFinite(value) && value >= 0 ? value : "invalid"
    }

    const display = (field: Field, value: number | undefined) =>
      value === undefined
        ? "none"
        : value === 0 && field !== "rate.minutes"
          ? "no limit"
          : field === "rate.minutes"
          ? `${value}m`
          : field.startsWith("context.")
            ? `${value}%`
            : money(value)

    const clearSession = (sessionID: string) =>
      updateSessions((draft) => {
        if (draft[sessionID]) draft[sessionID].limits = undefined
      })

    function LimitsDialog(props: { sessionID: string; onEdit: (field: Field) => void }) {
      const [index, setIndex] = createSignal(0)
      // Reactive, so values and the stop message update in place, e.g. after clearing session values.
      const resolved = createMemo(() => limits(props.sessionID))
      const stop = createMemo(() => stopReason(props.sessionID, now()))
      const title = () => context.data.session.get(props.sessionID)?.title
      const move = (delta: number) => setIndex((index() + delta + FIELDS.length) % FIELDS.length)

      // Removed with the dialog. The dialog host owns Escape.
      context.keymap.layer(() => ({
        mode: "modal",
        commands: [
          { bind: "up,k", title: "Previous limit", group: "Cost limits", run: () => move(-1) },
          { bind: "down,j", title: "Next limit", group: "Cost limits", run: () => move(1) },
          { bind: "return", title: "Edit limit", group: "Cost limits", run: () => props.onEdit(FIELDS[index()]) },
          {
            bind: "ctrl+r",
            title: "Clear session values",
            group: "Cost limits",
            run: () => void clearSession(props.sessionID),
          },
        ],
      }))

      return (
        <box flexDirection="column" paddingLeft={2} paddingRight={2} paddingTop={1} paddingBottom={1}>
          <box flexDirection="row">
            <text fg={theme.text.base}>
              <b>Cost limits</b>
            </text>
            <box flexGrow={1} />
            {/* Clickable like the built-in dialog header. */}
            <text fg={theme.text.muted} flexShrink={0} onMouseUp={() => context.ui.dialog.clear()}>
              esc
            </text>
          </box>
          <Show when={title()}>
            <text fg={theme.text.muted} wrapMode="none">
              {title()}
            </text>
          </Show>
          <Show when={stop()}>
            {/* Same treatment as an error toast: a colored bar beside the message. */}
            <box marginTop={1} paddingLeft={1} border={["left"]} borderColor={theme.text.feedback.error.base}>
              <text fg={theme.text.base} wrapMode="word">
                {stop()}. Raise a limit to continue.
              </text>
            </box>
          </Show>
          <text marginTop={1} fg={theme.text.muted} wrapMode="none">
            Spent {money(context.data.session.cost(props.sessionID))} · {money(rate(props.sessionID, now()))} in last{" "}
            {minutes(props.sessionID)}m
          </text>
          <box marginTop={1} flexDirection="column">
            <For each={FIELDS}>
              {(field, i) => {
                const entry = () => resolved()[field]
                const selected = () => i() === index()
                return (
                  <box
                    flexDirection="row"
                    paddingLeft={1}
                    paddingRight={1}
                    backgroundColor={selected() ? theme.background.selection : undefined}
                    onMouseDown={() => {
                      setIndex(i())
                      props.onEdit(field)
                    }}
                  >
                    <text fg={theme.text.base} flexGrow={1} wrapMode="none">
                      {LABELS[field]}
                    </text>
                    <text fg={entry()?.source === "session" ? theme.text.base : theme.text.muted} wrapMode="none">
                      {display(field, entry()?.value)}
                    </text>
                    <text fg={theme.text.muted} width={10} wrapMode="none">
                      {" "}
                      {entry()?.source ?? ""}
                    </text>
                  </box>
                )
              }}
            </For>
          </box>
          <text marginTop={1} fg={theme.text.muted} wrapMode="none">
            ↑↓ select · enter edit · ctrl+r clear session values
          </text>
        </box>
      )
    }

    /** Shows the limits dialog until it closes or a field is picked for editing. */
    function showLimits(sessionID: string) {
      return new Promise<Field | undefined>((resolve) => {
        let settled = false
        const done = (value: Field | undefined) => {
          if (settled) return
          settled = true
          resolve(value)
        }
        context.ui.dialog.show(
          () => <LimitsDialog sessionID={sessionID} onEdit={done} />,
          () => done(undefined),
        )
      })
    }

    async function menu(sessionID: string) {
      if (menuOpen) return
      menuOpen = true
      try {
        while (true) {
          const picked = await showLimits(sessionID)
          if (picked === undefined) return
          const current = get(sessions[sessionID]?.limits, picked)
          // Showing the prompt replaces the limits dialog; the loop reopens it afterwards.
          const input = await context.ui.dialog.prompt({
            title: LABELS[picked],
            description: "Session value. Leave blank to use the default.",
            value: current === undefined ? "" : `${current}`,
          })
          if (input === undefined) continue
          const value = parse(input)
          if (value === "invalid") {
            context.ui.toast.show({ message: `Not a number: ${input}`, variant: "error" })
            continue
          }
          await updateSessions((draft) => {
            const state = (draft[sessionID] ??= {})
            state.limits = set(state.limits ?? {}, picked, value)
          })
        }
      } finally {
        menuOpen = false
      }
    }

    // Execution starts before its first step, so a prompt sent from elsewhere is stopped before any model request.
    const offExecution = context.data.on("session.execution.started", (event) => {
      void check(root(event.data.sessionID), "started")
    })
    const offStarted = context.data.on("session.step.started", (event) => {
      void check(root(event.data.sessionID), "started")
    })
    const offEnded = context.data.on("session.step.ended", (event) => {
      const sessionID = root(event.data.sessionID)
      const time = Date.now()
      updateSteps((draft) => {
        const window = minutes(sessionID) * 60_000
        draft[sessionID] = [...(draft[sessionID] ?? []).filter((step) => step.time >= time - window), {
          time,
          cost: event.data.cost,
        }]
      })
      void check(sessionID, "ended")
    })

    type Level = "warning" | "error" | undefined
    const level = (value: number | undefined, warn: number | undefined, error: number | undefined): Level =>
      value === undefined
        ? undefined
        : error !== undefined && value >= error
          ? "error"
          : warn !== undefined && value >= warn
            ? "warning"
            : undefined
    // Warn reads as yellow text; error inverts to a red background so it is hard to miss.
    const styleOf = (value: Level) =>
      value === "error"
        ? { fg: theme.background.base, bg: theme.text.feedback.error.base }
        : { fg: value === "warning" ? theme.text.feedback.warning.base : theme.text.muted }
    type Section = { text: string; level: Level }

    function Status(props: { sessionID: string }) {
      const sessionID = createMemo(() => root(props.sessionID))
      // Each section shows when at least one of its thresholds is set, including 0 for "show without a limit".
      const sections = createMemo(() => {
        const id = sessionID()
        const resolved = limits(id)
        const configured = (...fields: Field[]) => fields.some((field) => resolved[field] !== undefined)
        const result: Section[] = []
        if (configured("total.warn", "total.stop")) {
          const totalWarn = active(resolved, "total.warn")
          const totalStop = active(resolved, "total.stop")
          const limit = totalStop ?? totalWarn
          const spent = context.data.session.cost(id)
          result.push({
            text: limit === undefined ? money(spent) : `${money(spent)} / ${money(limit)}`,
            level: level(spent, totalWarn, totalStop),
          })
        }
        if (configured("rate.warn", "rate.stop")) {
          const rateWarn = active(resolved, "rate.warn")
          const rateStop = active(resolved, "rate.stop")
          const limit = rateStop ?? rateWarn
          const recent = rate(id, now())
          result.push({
            text: `${money(recent)}/${minutes(id)}m${limit === undefined ? "" : ` / ${money(limit)}`}`,
            level: level(recent, rateWarn, rateStop),
          })
        }
        // Context thresholds are display only; nothing stops on them.
        const contextWarn = active(resolved, "context.warn")
        const contextError = active(resolved, "context.error")
        if (configured("context.warn", "context.error")) {
          const usage = contextUsage(props.sessionID)
          if (usage)
            result.push({
              text: `ctx ${tokens(usage.total)}${usage.percent === undefined ? "" : ` (${usage.percent}%)`}`,
              level: level(usage.percent, contextWarn, contextError),
            })
        }
        return result
      })
      return (
        <Show when={sections().length > 0}>
          <box flexShrink={0} flexDirection="row" paddingLeft={1}>
            <text fg={theme.text.muted} wrapMode="none">
              <For each={sections()}>
                {(section, index) => (
                  <>
                    {index() > 0 ? " · " : ""}
                    <span style={styleOf(section.level)}>{section.text}</span>
                  </>
                )}
              </For>
            </text>
          </box>
        </Show>
      )
    }

    const offSlot = context.ui.slot({
      append: "session.composer.top",
      render: ({ sessionID }) => <Status sessionID={sessionID} />,
    })

    const viewed = () => {
      const route = context.ui.router.current()
      return route.type === "session" ? root(route.sessionID) : undefined
    }

    // Blocks Enter while the viewed session is over a stop limit, so the prompt is never sent.
    // Disabled below the limit, leaving Enter to the prompt. Dialogs handle their own Enter.
    context.keymap.layer(() => ({
      mode: "base",
      priority: 10,
      commands: [
        {
          id: "cost-limits.guard-submit",
          title: "Cost limit: block submit",
          bind: "return",
          enabled: () => {
            const id = viewed()
            return id !== undefined && stopReason(id, now()) !== undefined
          },
          run: () => {
            const id = viewed()
            const reason = id && stopReason(id)
            if (!id || !reason) return false
            // Commands and shell input cost nothing, so let them through. The plugin API has no prompt text, so
            // this reads the focused textarea the same way the built-in prompt does.
            const text = (context.renderer.currentFocusedRenderable as { plainText?: string } | null)?.plainText
            if (text !== undefined && /^\s*[\/!]/.test(text)) return false
            showStop(id, reason)
          },
        },
      ],
    }))

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "cost-limits.menu",
          title: "Session cost limits",
          group: "Plugins",
          bind: false,
          palette: true,
          slash: { name: "cost" },
          enabled: () => context.ui.router.current().type === "session",
          run: () => {
            const route = context.ui.router.current()
            if (route.type === "session") void menu(root(route.sessionID))
          },
        },
      ],
    }))

    return () => {
      registry.delete(import.meta.url)
      clearInterval(timer)
      offExecution()
      offStarted()
      offEnded()
      offSlot()
    }
  },
})
