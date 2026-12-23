import { Schema } from "effect"
import { Rpc, RpcGroup } from "effect/rpc"

const OpenCodeSessionSummary = Schema.Struct({
  database: Schema.String,
  id: Schema.String,
  title: Schema.String,
  directory: Schema.String,
  timeCreated: Schema.Number,
  timeUpdated: Schema.Number,
  messageCount: Schema.Number,
  preview: Schema.optional(Schema.String),
})

const OpenCodeSessionList = Schema.Struct({
  databases: Schema.Array(Schema.String),
  sessions: Schema.Array(OpenCodeSessionSummary),
  legacySessions: Schema.Number,
  errors: Schema.Array(Schema.String),
})

const OpenCodeSessionPrepared = Schema.Struct({
  token: Schema.String,
  info: Schema.Unknown,
  title: Schema.String,
  total: Schema.Number,
})

const OpenCodeSessionPage = Schema.Struct({
  messages: Schema.Array(Schema.Unknown),
  next: Schema.optional(Schema.Number),
})

/** Lists sessions saved by an installed OpenCode. The main process opens those databases read-only. */
export const OpenCodeSessionsList = Rpc.make("OpenCodeSessionsList", {
  success: OpenCodeSessionList,
})

/**
 * Reserves fresh message ids for one import and returns the session info. The token keeps the mapping in the main
 * process so a large transcript can be read a page at a time without rebuilding it for every page.
 */
export const OpenCodeSessionPrepare = Rpc.make("OpenCodeSessionPrepare", {
  payload: {
    database: Schema.String,
    sessionID: Schema.String,
    directory: Schema.String,
  },
  success: OpenCodeSessionPrepared,
})

/** Reads one page of a prepared transcript. `next` is the offset of the following page, or absent at the end. */
export const OpenCodeSessionPageRead = Rpc.make("OpenCodeSessionPageRead", {
  payload: {
    token: Schema.String,
    offset: Schema.Number,
    limit: Schema.optional(Schema.Number),
  },
  success: OpenCodeSessionPage,
})

/** Drops the prepared id map once the import succeeds or fails. */
export const OpenCodeSessionRelease = Rpc.make("OpenCodeSessionRelease", {
  payload: { token: Schema.String },
})

export const OpenCodeRpcs = RpcGroup.make(
  OpenCodeSessionsList,
  OpenCodeSessionPrepare,
  OpenCodeSessionPageRead,
  OpenCodeSessionRelease,
)

export type OpenCodeSessionSummary = Schema.Schema.Type<typeof OpenCodeSessionSummary>

export type OpenCodeSessionList = Schema.Schema.Type<typeof OpenCodeSessionList>

export type OpenCodeSessionPrepared = Schema.Schema.Type<typeof OpenCodeSessionPrepared>

export type OpenCodeSessionPage = Schema.Schema.Type<typeof OpenCodeSessionPage>

export type OpenCodeSessionPrepareInput = {
  readonly database: string
  readonly sessionID: string
  readonly directory: string
}

export type OpenCodeSessionPageInput = {
  readonly token: string
  readonly offset: number
  readonly limit?: number | undefined
}
