export class LegacyStateError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "LegacyStateError";
    this.code = code;
  }
}
