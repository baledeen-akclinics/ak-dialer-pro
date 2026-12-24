// An error with an HTTP status and a message that is safe to show to the user.
'use strict';
class HttpError extends Error { constructor(code, message) { super(message); this.code = code; } }
module.exports = { HttpError };
