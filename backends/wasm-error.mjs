export class OutOfMemoryError extends Error {
  constructor(message) {
    super(message);
    this.name = "OutOfMemoryError";
  }
}
