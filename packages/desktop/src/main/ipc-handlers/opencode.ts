import { Effect } from "effect"
import { OpenCodeRpcs } from "../../shared/ipc-rpc/opencode"
import {
  listOpenCodeSessions,
  prepareOpenCodeSession,
  readOpenCodeSessionPage,
  releaseOpenCodeSession,
} from "../opencode-import"

const attempt = <Value>(run: () => Value) =>
  Effect.try({
    try: run,
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  }).pipe(Effect.orDie)

export const openCodeHandlers = OpenCodeRpcs.toLayer(
  Effect.succeed(
    OpenCodeRpcs.of({
      OpenCodeSessionsList: () => attempt(() => listOpenCodeSessions()),
      OpenCodeSessionPrepare: ({ database, sessionID, directory }) =>
        attempt(() => prepareOpenCodeSession({ database, sessionID, directory })),
      OpenCodeSessionPageRead: ({ token, offset, limit }) =>
        attempt(() => readOpenCodeSessionPage({ token, offset, limit })),
      OpenCodeSessionRelease: ({ token }) => Effect.sync(() => releaseOpenCodeSession(token)),
    }),
  ),
)
