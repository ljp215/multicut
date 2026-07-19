export class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = "AppError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function asAppError(error) {
  if (error instanceof AppError) return error;
  return new AppError(500, "internal_error", "MultiCut 遇到了未预期的错误。", {
    reason: error instanceof Error ? error.message : String(error)
  });
}
