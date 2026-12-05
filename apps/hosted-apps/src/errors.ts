export type HostedAppsErrorCode =
  | "bad_request"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "payload_too_large"
  | "internal";

const statusByCode: Readonly<Record<HostedAppsErrorCode, number>> = {
  bad_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  payload_too_large: 413,
  internal: 500,
};

export class HostedAppsError extends Error {
  readonly code: HostedAppsErrorCode;
  readonly statusCode: number;

  constructor(code: HostedAppsErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "HostedAppsError";
    this.code = code;
    this.statusCode = statusByCode[code];
  }
}
