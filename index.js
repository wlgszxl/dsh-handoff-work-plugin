/**
 * dsh-session-handoff — lets an agent create a fresh ordinary session in its
 * own workspace, inherit the caller's session-level model selection, name it
 * by the numbered handoff convention, and deliver the handoff as its first
 * user message.
 */
import { randomUUID } from 'node:crypto'

export const name = 'session-handoff'
export const inject = ['tools', 'sessions', 'sessionController', 'sessionTitle', 'sessionProjections', 'workspaceRegistry']

function truncateUtf8(text, maxBytes) {
  let out = ''
  let used = 0
  for (const ch of text) {
    const size = Buffer.byteLength(ch, 'utf8')
    if (used + size > maxBytes) break
    out += ch
    used += size
  }
  return out
}

/** Next `{base}-{NN}` title: increment a trailing number or start at -01. */
export function nextHandoffTitle(sourceTitle, taken = new Set()) {
  const match = /^(.*)-(\d{2,})$/.exec(sourceTitle)
  const base = match ? match[1] : sourceTitle
  let seq = match ? Number.parseInt(match[2], 10) + 1 : 1
  let candidate
  do {
    const digits = String(seq)
    candidate = `${base}-${digits.padStart(Math.max(2, digits.length), '0')}`
    seq += 1
  } while (taken.has(candidate))
  return candidate
}

function titleOfHeader(ctx, header) {
  const live = ctx.sessions.get(header.id)
  if (live !== undefined) {
    const title = ctx.sessionTitle.get(live)?.title
    if (typeof title === 'string' && title.length > 0) return title
  }
  try {
    const snapshot = ctx.sessionProjections.getProjectionsFromCache(header, ['title'], { acceptLowerFormatVersion: true })
    const title = snapshot?.values?.title
    if (typeof title === 'string' && title.length > 0) return title
  } catch {
    // A cold or legacy session may have no readable title cache; it simply does not reserve a name.
  }
  return undefined
}

function collectTakenTitles(ctx, workspace) {
  const taken = new Set()
  if (workspace === undefined) return taken
  for (const header of workspace.getSessionHeaders()) {
    const title = titleOfHeader(ctx, header)
    if (title !== undefined) taken.add(title)
  }
  return taken
}

function makeTool(ctx) {
  return {
  name: 'session_create',
  description: [
    'Create a new ordinary blank session in the same workspace/folder as the caller session,',
    "inherit the caller session's model selection (provider, model, reasoning effort),",
    "auto-name it as '{source title}-{NN}' following the handoff naming convention (incrementing a trailing number),",
    'and deliver the handoff content as the new session\'s first user message so it starts working.',
    'Use this when the user asks to hand off the current task to a new session or wants you to create the handoff session yourself.',
    'Returns the new session id, title, workspace and model; it does not wait for the new session to finish.'
  ].join(' '),
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      handoff: {
        type: 'string',
        description: 'Complete handoff content for the new session: goal, current progress, key files and decisions, blockers, next steps, and the first task to do.'
      }
    },
    required: ['handoff']
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        sessionId: { type: 'string' },
        title: { type: 'string' },
        cwd: { type: 'string' },
        workspaceId: { type: 'string' },
        accepted: { type: 'boolean' },
        model: {
          type: 'object',
          additionalProperties: false,
          properties: {
            provider: { type: 'string' },
            model: { type: 'string' },
            reasoningEffort: { type: 'string' }
          },
          required: ['provider', 'model']
        }
      },
      required: ['sessionId', 'title', 'cwd', 'accepted']
    },
    render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
  },
  async execute(args, exec) {
    const handoff = args?.handoff
    if (typeof handoff !== 'string' || handoff.trim().length === 0) {
      throw new Error('session_create: handoff must be a non-blank string')
    }
    const caller = exec.agent
    if (caller === undefined) throw new Error('session_create requires a calling agent')
    exec.signal?.throwIfAborted?.()
    const callerId = caller.id
    const sourceSession = caller.session
    const sourceHeader = sourceSession.header
    const sourceTitle = ctx.sessionTitle.get(sourceSession)?.title ?? '会话'

    // Same workspace as the caller. A subagent or detached session falls back
    // to the folder recorded in its own session header.
    let workspace = ctx.workspaceRegistry.list().find(candidate => candidate.sessionIds.includes(callerId))
    if (workspace === undefined && typeof sourceHeader.cwd === 'string' && sourceHeader.cwd.length > 0) {
      workspace = await ctx.workspaceRegistry.resolveByPath(sourceHeader.cwd)
    }
    const cwd = workspace?.path ?? sourceHeader.cwd
    if (workspace === undefined && (typeof cwd !== 'string' || cwd.length === 0)) {
      throw new Error('session_create: cannot determine the caller session workspace or folder')
    }

    const taken = collectTakenTitles(ctx, workspace)
    const desiredTitle = nextHandoffTitle(sourceTitle, taken)

    // Capture the caller's current session-level model selection before creating.
    const sourceSelection = caller.model.current()
    const selection = sourceSelection === undefined ? undefined : {
      provider: sourceSelection.provider,
      model: sourceSelection.model,
      ...(sourceSelection.reasoningEffort === undefined ? {} : { reasoningEffort: sourceSelection.reasoningEffort })
    }

    const created = await ctx.sessionController.create(workspace === undefined ? { cwd } : { workspaceId: workspace.id })
    const childId = created.sessionId
    try {
      const found = await ctx.sessionController.resolveAgent(childId)
      if ('error' in found) throw found.error
      const child = found.agent

      // Session-local selection only: do not touch the global default model.
      if (selection !== undefined) child.model.select(selection)

      // Pin the handoff name before the first prompt, so automatic title generation stays off.
      let renamed = await ctx.sessionController.rename({ sessionId: childId, title: desiredTitle })
      if (renamed.title !== desiredTitle) {
        // The title service caps UTF-8 bytes. Keep the required numeric suffix intact.
        const suffixMatch = /-(\d{2,})$/.exec(desiredTitle)
        if (suffixMatch === null) throw new Error(`session_create: title normalization changed "${desiredTitle}" to "${renamed.title}"`)
        const suffix = suffixMatch[0]
        const base = desiredTitle.slice(0, -suffix.length)
        const maxBytes = Buffer.byteLength(renamed.title, 'utf8')
        const room = maxBytes - Buffer.byteLength(suffix, 'utf8')
        const adjusted = room > 0 ? `${truncateUtf8(base, room).trimEnd()}${suffix}` : ''
        if (adjusted.length === 0) throw new Error('session_create: title limit is too small for the handoff suffix')
        renamed = await ctx.sessionController.rename({ sessionId: childId, title: adjusted })
        if (renamed.title !== adjusted) throw new Error(`session_create: could not apply handoff title "${adjusted}" (got "${renamed.title}")`)
      }

      exec.signal?.throwIfAborted?.()
      await ctx.sessionController.prompt({
        requestId: randomUUID(),
        sessionId: childId,
        mode: 'queue',
        content: [{ type: 'text', text: handoff }]
      }, exec.signal)

      return {
        sessionId: childId,
        title: ctx.sessionTitle.get(child.session)?.title ?? renamed.title,
        cwd: child.session.header.cwd ?? cwd,
        ...(workspace === undefined ? {} : { workspaceId: workspace.id }),
        accepted: true,
        ...(selection === undefined ? {} : { model: selection })
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(`session_create: new session "${childId}" was created but handoff setup failed: ${message}`)
    }
  }
  }
}

export function apply(ctx) {
  ctx.effect(() => ctx.tools.register(makeTool(ctx)))
}
