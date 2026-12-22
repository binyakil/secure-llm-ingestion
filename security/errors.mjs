export class SecurityError extends Error {
  constructor(code, status = 422) {
    super(code);
    this.name = 'SecurityError';
    this.code = code;
    this.status = status;
  }
}
