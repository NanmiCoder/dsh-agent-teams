/** HTTP-mappable error raised by runtime-control and per-agent control operations. */
export class RuntimeControlError extends Error {
    status;
    revision;
    code;
    details;
    constructor(status, message, revision, code, details) {
        super(message);
        this.status = status;
        this.revision = revision;
        this.code = code;
        this.details = details;
        this.name = 'RuntimeControlError';
    }
}
