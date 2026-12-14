// Typed errors for the artefact subsystem. Every error carries a stable `code`
// so tool wrappers and the HTTP server can map failures without string matching.

export class ArtefactError extends Error {
  constructor(code, message) {
    super(message);
    this.name = new.target.name;
    this.code = code;
  }
}

export class InvalidInputError extends ArtefactError {
  constructor(message) { super('invalid_input', message); }
}

export class InvalidPathError extends ArtefactError {
  constructor(message) { super('invalid_path', message); }
}

export class DisallowedExtensionError extends ArtefactError {
  constructor(message) { super('disallowed_extension', message); }
}

export class LimitExceededError extends ArtefactError {
  constructor(message) { super('limit_exceeded', message); }
}

export class ForbiddenContentError extends ArtefactError {
  constructor(message) { super('forbidden_content', message); }
}

export class ArtefactNotFoundError extends ArtefactError {
  constructor(message) { super('not_found', message); }
}

export class NotOwnerError extends ArtefactError {
  constructor(message) { super('not_owner', message); }
}
