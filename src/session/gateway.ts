import type { CollaborationEnvelope } from '../protocol/types.js'

/** Stable pre-delivery failure categories. */
export type DeliveryFailureCode =
  | 'PLUGIN_STOPPING'
  | 'TARGET_NOT_FOUND'
  | 'TARGET_ARCHIVED'
  | 'TARGET_SUBAGENT'
  | 'RESUME_NOT_ALLOWED'
  | 'TARGET_WRITER_HELD'
  | 'TARGET_UNAVAILABLE'

/** Outcome of one attempt to install a remote Session message into a target Session inbox. */
export type DeliveryOutcome =
  | {
    status: 'delivered'
    /** Message id returned by the target DSH inbox. */
    deliveredMessageId: string
  }
  | {
    status: 'rejected'
    code: DeliveryFailureCode
    message: string
  }
  | {
    status: 'unknown'
    code: 'DELIVERY_UNKNOWN'
    message: string
  }

/** A request to deliver one collaboration envelope to its configured target Session. */
export interface DeliveryRequest {
  envelope: CollaborationEnvelope
  /** Whether an unloaded target Session may be resumed for this delivery. */
  allowResume: boolean
  /** Lifecycle or caller cancellation; never resume or deliver after abort. */
  signal: AbortSignal
}

/** Narrow Session-delivery seam used by the collaboration runtime. */
export interface SessionGateway {
  deliver(request: DeliveryRequest): Promise<DeliveryOutcome>
}
