import type { FastifyInstance } from 'fastify'
import fp from 'fastify-plugin'
import { SessionRefError, type SessionManager } from '../domain/session-manager.js'

/** The params that carry a session id, on the session and delegation routes. */
const REF_PARAMS = ['uuid', 'rootUuid'] as const

/**
 * Lets every `/api/sessions/:uuid…` and `/api/delegation/:rootUuid` route take
 * a session name in place of the id, by swapping the param before the handler
 * reads it. Handlers keep working in ids and need no changes.
 *
 * Register after the auth plugin: resolving first would let an unauthenticated
 * caller probe which names exist.
 */
export function sessionRefPlugin(manager: SessionManager) {
  return fp(async (app: FastifyInstance) => {
    app.addHook('preHandler', async (req, reply) => {
      const params = req.params as Record<string, string> | undefined
      const param = REF_PARAMS.find((p) => params?.[p] !== undefined)
      if (!params || !param) return
      try {
        params[param] = await manager.resolveRef(params[param]!)
      } catch (err) {
        if (err instanceof SessionRefError) return reply.code(404).send({ error: err.message })
        throw err
      }
    })
  })
}
