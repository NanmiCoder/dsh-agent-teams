/** Shared HTTP-mappable error for durable team runtime and agent controls. */
export interface RuntimeControlErrorDetails {
  readonly [key: string]: unknown
}

/** HTTP-mappable error raised by runtime-control and per-agent control operations. */
export class RuntimeControlError extends Error {
  constructor(
    readonly status: 400 | 404 | 409 | 500,
    message: string,
    readonly revision?: number,
    readonly code?: string,
    readonly details?: RuntimeControlErrorDetails,
  ) {
    super(message)
    this.name = 'RuntimeControlError'
  }
}
